// SPEC-3-002 / F3-T05 — Fábrica envia cadastro, régua e notas ao Funil.
//
// Dois passos separados de propósito:
//   POST /backend/v1/sync/enfileirar  — monta o envelope v1 e grava no outbox (nunca perde)
//   POST /backend/v1/sync/despachar   — tenta enviar o que está pendente, com retry limitado
//
// Separados porque gravar e enviar têm riscos diferentes: o enfileirar tem de ser rápido e
// confiável (é o que o usuário espera ao salvar), o despachar pode falhar e ser repetido.
// Até 5 tentativas; depois `esgotado` e o admin vê no painel. O receptor é idempotente, então
// repetir envio depois de timeout não duplica nada.
//
// Toda a lógica é INLINE (VM própria do Skip: declaração de topo não é visível no callback).

// ---------- ENFILEIRAR ----------
routerAdd(
  'POST',
  '/backend/v1/sync/enfileirar',
  (e) => {
    if (!e.auth) return e.unauthorizedError('Autenticação necessária')
    if (e.auth.getString('role') !== 'admin')
      return e.forbiddenError('Só admin enfileira evento de sincronização')

    // ---- contrato v1 (inline: o callback tem VM própria) ----
    var AUTORIDADE = {
      cadastro_upsert: 'fabrica',
      catalogo_aprovado: 'fabrica',
      pontuacao_snapshot: 'fabrica',
      identidade_alias: 'fabrica',
      identidade_revogacao: 'fabrica',
      identidade_solicitada: 'funil',
      estado_comercial: 'funil',
      protecao_global: 'funil',
    }
    var DOMINIOS_VALIDOS = ['cadastro', 'catalogo', 'pontuacao', 'comercial', 'protecao', 'alias']
    var jsonCanonico = function (valor) {
      var t = typeof valor
      if (valor === null || t === 'undefined') return 'null'
      if (t === 'number') return isFinite(valor) ? String(valor) : 'null'
      if (t === 'boolean') return valor ? 'true' : 'false'
      if (t === 'string') return JSON.stringify(valor)
      if (Array.isArray(valor)) {
        var itens = []
        for (var i = 0; i < valor.length; i++) itens.push(jsonCanonico(valor[i]))
        return '[' + itens.join(',') + ']'
      }
      var chaves = Object.keys(valor).sort()
      var pares = []
      for (var k = 0; k < chaves.length; k++) {
        var c = chaves[k]
        var v = valor[c]
        if (v === undefined) continue
        pares.push(JSON.stringify(c) + ':' + jsonCanonico(v))
      }
      return '{' + pares.join(',') + '}'
    }
    var hashDe = function (texto) {
      var h1 = 0x811c9dc5
      var h2 = 0x1000193
      for (var i = 0; i < texto.length; i++) {
        var c = texto.charCodeAt(i)
        h1 = (h1 ^ c) >>> 0
        h1 = Math.imul(h1, 0x01000193) >>> 0
        h2 = (h2 + Math.imul(c, i + 1)) >>> 0
      }
      var saida = ''
      for (var k = 0; k < 8; k++) {
        saida += ((h1 ^ (h2 + k * 0x9e3779b9)) >>> 0).toString(16).padStart(8, '0')
      }
      return saida.substring(0, 64)
    }

    const body = e.requestInfo().body || {}
    const entidade = String(body.entidade_global_id || '')
    const tipo = String(body.tipo_evento || 'cadastro_upsert')
    const dominio = String(body.dominio || 'cadastro')
    const ambiente = String(body.ambiente || 'teste')
    const revisao = Math.max(1, Math.floor(Number(body.revisao) || 1))
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {}

    if (!entidade) return e.badRequestError('entidade_global_id é obrigatório')
    if (AUTORIDADE[tipo] !== 'fabrica')
      return e.json(403, {
        erro: 'autoridade',
        detalhe:
          'a Fábrica só emite ' +
          Object.keys(AUTORIDADE).filter((k) => AUTORIDADE[k] === 'fabrica'),
      })
    if (DOMINIOS_VALIDOS.indexOf(dominio) === -1)
      return e.badRequestError('dominio inválido: ' + dominio)
    if (ambiente === 'real')
      return e.json(400, {
        erro: 'ambiente real recusado nesta fase',
        motivo: 'ambiente_real',
        detalhe: 'a fase 3 é só teste; o canal existe mas não transporta produção',
      })

    // Evento determinístico: mesma entidade + tipo + revisão = mesmo evento_id.
    // Isso é o que torna o reenvio seguro: o receptor reconhece e responde "duplicado".
    // A entidade PRECISA entrar na chave: sem ela, duas empresas na mesma revisão colidem.
    const hash = hashDe(jsonCanonico(payload))
    const semente = tipo + '|' + entidade + '|r' + revisao
    const chaveCurta = hashDe(semente).substring(0, 24)
    // Legível e determinístico: o hash sozinho não diz de quem é o evento no painel,
    // e a entidade explícita evita que duas empresas na mesma revisão colidam.
    const eventoIdFinal =
      'fabrica:' + ambiente + ':evento:' + chaveCurta + ':' + tipo + ':' + entidade + ':r' + revisao

    // Já enfileirado? Mesmo evento e mesmo hash = nada a fazer.
    let existente = null
    try {
      const achados = $app.findRecordsByFilter('sync_outbox', 'evento_id = {:e}', '', 1, 0, {
        e: eventoIdFinal,
      })
      if (achados.length > 0) existente = achados[0]
    } catch (_) {}

    if (existente) {
      const hashAnt = String(existente.getString('payload_hash') || '')
      if (hashAnt === hash) {
        return e.json(200, {
          acao: 'ja_enfileirado',
          evento_id: eventoIdFinal,
          estado: existente.getString('estado'),
          detalhe: 'mesmo evento e mesmo hash',
        })
      }
      return e.json(409, {
        acao: 'conflito',
        evento_id: eventoIdFinal,
        detalhe: 'mesma entidade e revisão com payload diferente; incremente a revisão',
      })
    }

    let reg
    try {
      const col = $app.findCollectionByNameOrId('sync_outbox')
      reg = new Record(col)
      reg.set('evento_id', eventoIdFinal)
      reg.set('origem', 'fabrica')
      reg.set('ambiente', ambiente)
      reg.set('tipo_evento', tipo)
      reg.set('dominio', dominio)
      reg.set('entidade_global_id', entidade)
      reg.set('revisao', revisao)
      reg.set('payload_hash', hash)
      // NUNCA JSON.stringify num campo json do Skip: a string virá como []uint8
      // (array de bytes) na leitura e o receptor recusa "payload não é objeto".
      // Gravar o OBJETO — o runtime serializa sozinho.
      reg.set('payload', payload)
      reg.set('estado', 'pendente')
      reg.set('tentativas', 0)
      $app.save(reg)
    } catch (err) {
      return e.json(500, { erro: 'falha ao enfileirar', detalhe: String(err).substring(0, 200) })
    }

    return e.json(201, {
      acao: 'enfileirado',
      evento_id: eventoIdFinal,
      payload_hash: hash,
      revisao: revisao,
      estado: 'pendente',
    })
  },
  $apis.requireAuth(),
)

// ---------- DESPACHAR ----------
routerAdd(
  'POST',
  '/backend/v1/sync/despachar',
  (e) => {
    if (!e.auth) return e.unauthorizedError('Autenticação necessária')
    if (e.auth.getString('role') !== 'admin') return e.forbiddenError('Só admin despacha')

    const token = String($secrets.get('SYNC_TOKEN_INTERAPP') || '')
    const destino = String($secrets.get('FUNIL_BACKEND_URL') || '').replace(/\/$/, '')
    if (!token || !destino) {
      return e.json(503, {
        erro: 'canal não configurado',
        detalhe: 'faltam SYNC_TOKEN_INTERAPP e/ou FUNIL_BACKEND_URL',
      })
    }

    const MAX_TENTATIVAS = 5
    const agoraMs = Date.now()

    // Pega pendentes cuja hora de tentar já passou. Ordena por criação: ordem de chegada.
    let pendentes = []
    try {
      pendentes = $app.findRecordsByFilter(
        'sync_outbox',
        "estado = 'pendente' || estado = 'falhou'",
        'created',
        50,
        0,
        {},
      )
    } catch (_) {}

    let enviados = 0
    let falhas = 0
    let esgotados = 0
    const detalhe = []

    for (let i = 0; i < pendentes.length; i++) {
      const reg = pendentes[i]

      // Backoff exponencial: 1, 2, 4, 8, 16 minutos.
      const tentativas = Number(reg.get('tentativas') || 0)
      if (tentativas >= MAX_TENTATIVAS) {
        reg.set('estado', 'esgotado')
        try {
          $app.save(reg)
        } catch (_) {}
        esgotados++
        detalhe.push({ evento_id: reg.getString('evento_id'), acao: 'esgotado' })
        continue
      }
      const proxima = String(reg.getString('proxima_tentativa') || '')
      if (proxima) {
        const quando = new Date(proxima).getTime()
        if (isFinite(quando) && quando > agoraMs) continue // ainda no intervalo
      }

      // ---- monta o envelope v1 ----
      // Campo json volta como objeto quando gravado como objeto; registros antigos
      // (gravados com JSON.stringify) voltam como byte[] — converter de volta.
      let payloadObj = {}
      try {
        const bruto = reg.get('payload')
        if (typeof bruto === 'string' && bruto) {
          payloadObj = JSON.parse(bruto)
        } else if (Object.prototype.toString.call(bruto) === '[object Array]') {
          // array de bytes: cada posição é um charCode
          let texto = ''
          for (let bi = 0; bi < bruto.length; bi++) texto += String.fromCharCode(Number(bruto[bi]))
          payloadObj = texto ? JSON.parse(texto) : {}
        } else if (bruto && typeof bruto === 'object') {
          payloadObj = bruto
        }
      } catch (_) {
        payloadObj = {}
      }
      if (
        !payloadObj ||
        typeof payloadObj !== 'object' ||
        Object.prototype.toString.call(payloadObj) === '[object Array]'
      ) {
        payloadObj = {}
      }

      const envelope = {
        contrato_versao: 1,
        evento_id: reg.getString('evento_id'),
        origem: 'fabrica',
        ambiente: reg.getString('ambiente'),
        tipo_evento: reg.getString('tipo_evento'),
        entidade_global_id: reg.getString('entidade_global_id'),
        dominio: reg.getString('dominio'),
        revisao: Number(reg.get('revisao') || 1),
        payload_hash: reg.getString('payload_hash'),
        payload: payloadObj,
        ocorrido_em: String(reg.getString('created') || new Date().toISOString()),
      }

      let status = 0
      let corpo = null
      let erroTxt = ''
      try {
        const res = $http.send({
          url: destino + '/backend/v1/sync/receber',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token,
          },
          body: JSON.stringify({ evento: envelope }),
          timeout: 10,
        })
        status = res.statusCode
        corpo = res.json
      } catch (err) {
        erroTxt = String(err).substring(0, 180)
      }

      // 200/201 = aplicado ou duplicado (idempotente). 409/400/403 = recusa definitiva:
      // repetir não resolve, então marca falhou sem gastar tentativa.
      const aceito = status === 200 || status === 201
      const definitivo = status === 400 || status === 403 || status === 409 || status === 422

      if (aceito) {
        reg.set('estado', 'enviado')
        reg.set('enviado_em', new Date().toISOString())
        reg.set('ultimo_erro', '')
        reg.set('resposta', JSON.stringify(corpo || {}))
        try {
          $app.save(reg)
        } catch (_) {}
        enviados++
        detalhe.push({
          evento_id: reg.getString('evento_id'),
          acao: 'enviado',
          recibo_remoto: corpo && corpo.recibo_id ? String(corpo.recibo_id) : '',
          resposta: corpo && corpo.acao ? String(corpo.acao) : '',
        })
        continue
      }

      const novaTentativa = tentativas + 1
      reg.set('tentativas', novaTentativa)
      reg.set(
        'ultimo_erro',
        erroTxt || 'HTTP ' + status + ' ' + JSON.stringify(corpo || {}).substring(0, 140),
      )
      if (definitivo) {
        reg.set('estado', 'falhou')
        reg.set('proxima_tentativa', '')
      } else if (novaTentativa >= MAX_TENTATIVAS) {
        reg.set('estado', 'esgotado')
        reg.set('proxima_tentativa', '')
        esgotados++
      } else {
        reg.set('estado', 'falhou')
        const espera = Math.pow(2, novaTentativa - 1) * 60 * 1000
        reg.set('proxima_tentativa', new Date(agoraMs + espera).toISOString())
      }
      try {
        $app.save(reg)
      } catch (_) {}
      falhas++
      detalhe.push({
        evento_id: reg.getString('evento_id'),
        acao: definitivo ? 'recusado' : 'falhou',
        status: status,
        tentativa: novaTentativa,
      })
    }

    // Saúde compacta junto com o resultado: quem chama já sabe o estado da fila.
    let total = []
    try {
      total = $app.findRecordsByFilter('sync_outbox', "id != ''", '', 2000, 0, {})
    } catch (_) {}
    const porEstado = { pendente: 0, enviado: 0, falhou: 0, esgotado: 0 }
    for (let i = 0; i < total.length; i++) {
      const st = String(total[i].getString('estado') || '')
      if (porEstado[st] !== undefined) porEstado[st]++
    }

    return e.json(200, {
      enviados: enviados,
      falhas: falhas,
      esgotados: esgotados,
      processados: pendentes.length,
      fila: porEstado,
      detalhe: detalhe,
    })
  },
  $apis.requireAuth(),
)

// ---------- SAÚDE DO OUTBOX ----------
routerAdd(
  'GET',
  '/backend/v1/sync/outbox-saude',
  (e) => {
    if (!e.auth) return e.unauthorizedError('Autenticação necessária')
    if (e.auth.getString('role') !== 'admin') return e.forbiddenError('Só admin')

    // countRecords não conta nesta VM: contar pelo tamanho da lista.
    let total = []
    try {
      total = $app.findRecordsByFilter('sync_outbox', "id != ''", '-created', 2000, 0, {})
    } catch (_) {}

    const porEstado = { pendente: 0, enviado: 0, falhou: 0, esgotado: 0 }
    let ultimoEnvio = ''
    const travados = []
    for (let i = 0; i < total.length; i++) {
      const r = total[i]
      const st = String(r.getString('estado') || '')
      if (porEstado[st] !== undefined) porEstado[st]++
      const env = String(r.getString('enviado_em') || '')
      if (env && env > ultimoEnvio) ultimoEnvio = env
      // Pendência que não avança é o que o admin precisa ver: esgotado ou preso em falha.
      if (st === 'esgotado' || (st === 'falhou' && Number(r.get('tentativas') || 0) >= 3)) {
        travados.push({
          evento_id: r.getString('evento_id'),
          estado: st,
          tentativas: Number(r.get('tentativas') || 0),
          erro: String(r.getString('ultimo_erro') || '').substring(0, 120),
        })
      }
    }

    return e.json(200, {
      canal: 'fabrica_outbox',
      destino_configurado: String($secrets.get('FUNIL_BACKEND_URL') || '').length > 0,
      token_configurado: String($secrets.get('SYNC_TOKEN_INTERAPP') || '').length > 0,
      total: total.length,
      por_estado: porEstado,
      ultimo_envio: ultimoEnvio,
      travados: travados,
      em_dia: porEstado.pendente === 0 && porEstado.falhou === 0 && porEstado.esgotado === 0,
    })
  },
  $apis.requireAuth(),
)
