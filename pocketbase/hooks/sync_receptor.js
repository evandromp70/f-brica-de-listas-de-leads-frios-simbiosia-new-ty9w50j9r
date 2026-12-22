// SPEC-3-002 / F3-T06 — receptor da Fábrica com APLICAÇÃO da projeção (SYNC-IDA-VOLTA, volta).
//
// v2 (25/11/2026): na F3-T04 este receptor só gravava recibo. Agora aplica de verdade.
//
// O que ele aplica: `estado_comercial` (primeira abordagem) e `protecao_global` (bloqueio),
// como projeção SOMENTE LEITURA em `comercial_projetado`. A autoridade é do Funil; a Fábrica
// recebe o fato e não o edita.
//
// Regra dura herdada da fase 2 e mantida: **ausência de evento NUNCA desbloqueia**. Só revisão
// maior autorizada altera o estado projetado. Isso protege contra "o outro lado voltou vazio e
// liberou todo mundo".
//
// Toda a lógica é INLINE no callback (VM própria do Skip: declaração de topo não é visível).

routerAdd(
  'POST',
  '/backend/v1/sync/receber',
  (e) => {
    const esperado = String($secrets.get('SYNC_TOKEN_INTERAPP') || '')
    if (!esperado) {
      return e.json(503, { erro: 'canal não configurado', detalhe: 'SYNC_TOKEN_INTERAPP ausente' })
    }

    const info = e.requestInfo()
    const headers = info.headers || {}
    const recebido = String(headers['x-sync-token'] || '').trim()
    const autorizacao = String(headers.authorization || '')
    const tokenHeader =
      recebido ||
      (autorizacao.toLowerCase().indexOf('bearer ') === 0 ? autorizacao.substring(7).trim() : '')

    if (!tokenHeader) return e.json(401, { erro: 'token de serviço ausente', motivo: 'sem_token' })
    if (tokenHeader.length !== esperado.length)
      return e.json(401, { erro: 'token de serviço inválido', motivo: 'token_invalido' })
    let diferenca = 0
    for (let i = 0; i < esperado.length; i++) {
      diferenca = diferenca | (esperado.charCodeAt(i) ^ tokenHeader.charCodeAt(i))
    }
    if (diferenca !== 0)
      return e.json(401, { erro: 'token de serviço inválido', motivo: 'token_invalido' })

    // ==== contrato v1, inline ====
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
    var TIPOS_IDENTIDADE = ['empresa', 'pessoa', 'contexto', 'produto']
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
        saida += ((h1 ^ (h2 + Math.imul(k, 0x9e3779b9))) >>> 0).toString(16).padStart(8, '0')
      }
      return saida.substring(0, 64)
    }
    var identidadeValida = function (id) {
      if (typeof id !== 'string') return false
      var partes = id.split(':')
      if (partes.length !== 4) return false
      if (partes[0] !== 'FAB') return false
      if (['teste', 'real'].indexOf(partes[1]) === -1) return false
      if (TIPOS_IDENTIDADE.indexOf(partes[2]) === -1) return false
      return partes[3].length > 0
    }
    var validarEnvelope = function (evento) {
      if (!evento || typeof evento !== 'object' || Array.isArray(evento))
        return { ok: false, motivo: 'envelope ausente ou não é objeto' }
      var chavesPermitidas = [
        'contrato_versao',
        'evento_id',
        'origem',
        'ambiente',
        'tipo_evento',
        'entidade_global_id',
        'dominio',
        'revisao',
        'payload_hash',
        'payload',
        'ocorrido_em',
        'referencia_ator_mapeada',
      ]
      for (var chave in evento) {
        if (chavesPermitidas.indexOf(chave) === -1)
          return { ok: false, motivo: 'campo não declarado: ' + chave }
      }
      if (evento.contrato_versao !== 1) return { ok: false, motivo: 'contrato_versao inválido' }
      if (['fabrica', 'funil'].indexOf(evento.origem) === -1)
        return { ok: false, motivo: 'origem inválida' }
      if (['teste', 'real'].indexOf(evento.ambiente) === -1)
        return { ok: false, motivo: 'ambiente inválido' }
      if (evento.ambiente === 'real')
        return { ok: false, motivo: 'ambiente real recusado nesta fase (apenas teste)' }
      if (typeof evento.tipo_evento !== 'string' || AUTORIDADE[evento.tipo_evento] === undefined)
        return { ok: false, motivo: 'tipo_evento inválido' }
      if (AUTORIDADE[evento.tipo_evento] !== evento.origem)
        return {
          ok: false,
          motivo: 'autoridade: ' + evento.origem + ' não emite ' + evento.tipo_evento,
        }
      var solicitacao = evento.tipo_evento === 'identidade_solicitada'
      if (solicitacao) {
        if (evento.entidade_global_id !== null)
          return { ok: false, motivo: 'identidade_solicitada exige entidade_global_id nulo' }
      } else {
        if (!identidadeValida(evento.entidade_global_id))
          return { ok: false, motivo: 'entidade_global_id inválido' }
      }
      if (DOMINIOS_VALIDOS.indexOf(evento.dominio) === -1)
        return { ok: false, motivo: 'dominio inválido' }
      if (
        typeof evento.revisao !== 'number' ||
        !isFinite(evento.revisao) ||
        evento.revisao !== Math.floor(evento.revisao) ||
        evento.revisao < 1
      )
        return { ok: false, motivo: 'revisao deve ser inteiro positivo' }
      if (typeof evento.ocorrido_em !== 'string' || !evento.ocorrido_em)
        return { ok: false, motivo: 'ocorrido_em obrigatório' }
      if (
        typeof evento.evento_id !== 'string' ||
        evento.evento_id.indexOf(evento.origem + ':' + evento.ambiente + ':evento:') !== 0
      )
        return { ok: false, motivo: 'evento_id fora do padrão' }
      var p = evento.payload
      if (!p || typeof p !== 'object' || Array.isArray(p))
        return { ok: false, motivo: 'payload ausente ou não é objeto' }
      var proibidos = ['owner', 'role', 'email_auth', 'token', 'senha', 'password', 'collection_id']
      for (var pk in p) {
        if (proibidos.indexOf(pk) !== -1)
          return { ok: false, motivo: 'payload proíbe campo: ' + pk }
      }
      var esperadoHash = hashDe(jsonCanonico(p))
      if (evento.payload_hash !== esperadoHash)
        return { ok: false, motivo: 'payload_hash diverge do payload' }
      return { ok: true }
    }

    // ---- token válido: valida o envelope ----
    const body = info.body && typeof info.body === 'object' ? info.body : {}
    const evento = body.evento
    if (!evento || typeof evento !== 'object' || Array.isArray(evento)) {
      return e.badRequestError('evento é obrigatório')
    }

    const origem = String(evento.origem || '')
    if (origem !== 'funil') {
      return e.json(403, {
        erro: 'origem não autorizada neste receptor',
        motivo: 'autoridade',
        detalhe: 'o receptor da Fábrica aceita origem=funil',
      })
    }

    const v = validarEnvelope(evento)
    if (!v.ok) {
      try {
        const col = $app.findCollectionByNameOrId('sync_inbox')
        const rej = new Record(col)
        rej.set('evento_id', String(evento.evento_id || 'invalido:' + Date.now()))
        rej.set('origem', 'funil')
        rej.set('ambiente', String(evento.ambiente || 'teste'))
        rej.set('tipo_evento', String(evento.tipo_evento || 'desconhecido'))
        rej.set(
          'dominio',
          DOMINIOS_VALIDOS.indexOf(evento.dominio) !== -1 ? evento.dominio : 'comercial',
        )
        rej.set('entidade_global_id', String(evento.entidade_global_id || ''))
        rej.set('revisao', Math.max(1, Math.floor(Number(evento.revisao) || 1)))
        rej.set('payload_hash', String(evento.payload_hash || 'sem-hash'))
        rej.set('estado', 'rejeitado')
        rej.set('resultado', JSON.stringify({ motivo: v.motivo }))
        $app.save(rej)
      } catch (_) {}
      return e.json(422, { acao: 'rejeitado', motivo: v.motivo })
    }

    const eventoId = String(evento.evento_id)
    const hash = String(evento.payload_hash)
    const ambiente = String(evento.ambiente)

    // ---- idempotência ----
    let existente = null
    try {
      const achados = $app.findRecordsByFilter(
        'sync_inbox',
        'evento_id = {:e} && origem = {:o} && ambiente = {:a}',
        '',
        1,
        0,
        { e: eventoId, o: origem, a: ambiente },
      )
      if (achados.length > 0) existente = achados[0]
    } catch (_) {}

    if (existente) {
      const hashAnterior = String(existente.getString('payload_hash') || '')
      const estadoAnterior = String(existente.getString('estado') || '')
      // 'rejeitado' não é fato aplicado: reenvio tem de poder entrar.
      if (hashAnterior === hash && estadoAnterior !== 'rejeitado') {
        return e.json(200, {
          acao: 'duplicado',
          recibo_id: existente.id,
          estado: estadoAnterior,
          detalhe: 'mesmo evento e mesmo hash — nada foi alterado',
        })
      }
      if (estadoAnterior === 'aplicado') {
        return e.json(409, {
          acao: 'conflito',
          recibo_id: existente.id,
          hash_anterior: hashAnterior,
          detalhe: 'evento já aplicado com outro payload; o admin resolve',
        })
      }
    }

    // ---- revisão: evento velho não reativa/desbloqueia ----
    let revisaoAplicada = 0
    try {
      const chaveEnt = String(evento.entidade_global_id || '')
      const anteriores = $app.findRecordsByFilter(
        'sync_inbox',
        "origem = {:o} && ambiente = {:a} && dominio = {:d} && entidade_global_id = {:e} && estado = 'aplicado'",
        '-revisao',
        1,
        0,
        { o: origem, a: ambiente, d: String(evento.dominio), e: chaveEnt },
      )
      if (anteriores.length > 0) revisaoAplicada = Number(anteriores[0].get('revisao') || 0)
    } catch (_) {}

    const revisaoEvento = Number(evento.revisao)
    const atrasado = revisaoEvento < revisaoAplicada
    const conflitoRevisao = revisaoEvento === revisaoAplicada && revisaoAplicada > 0 && !existente

    const col = $app.findCollectionByNameOrId('sync_inbox')
    let recibo = existente || new Record(col)
    recibo.set('evento_id', eventoId)
    recibo.set('origem', origem)
    recibo.set('ambiente', ambiente)
    recibo.set('tipo_evento', String(evento.tipo_evento))
    recibo.set('dominio', String(evento.dominio))
    recibo.set('entidade_global_id', String(evento.entidade_global_id || ''))
    recibo.set('revisao', revisaoEvento)
    recibo.set('payload_hash', hash)

    if (atrasado) {
      recibo.set('estado', 'atrasado')
      recibo.set('resultado', JSON.stringify({ revisao_aplicada: revisaoAplicada }))
      try {
        $app.save(recibo)
      } catch (_) {}
      return e.json(200, {
        acao: 'atrasado',
        recibo_id: recibo.id,
        detalhe: 'revisão ' + revisaoEvento + ' é menor que a aplicada (' + revisaoAplicada + ')',
      })
    }
    if (conflitoRevisao) {
      recibo.set('estado', 'conflito')
      recibo.set('resultado', JSON.stringify({ motivo: 'mesma revisão, payload diferente' }))
      try {
        $app.save(recibo)
      } catch (_) {}
      return e.json(409, {
        acao: 'conflito',
        recibo_id: recibo.id,
        detalhe: 'revisão ' + revisaoEvento + ' já aplicada com outro payload',
      })
    }

    // ---- aplica a projeção comercial/proteção ----
    const p = evento.payload || {}
    const ambienteLocal = ambiente === 'real' ? 'producao' : 'teste'
    let projecaoId = ''
    let criou = false

    try {
      if (evento.tipo_evento === 'estado_comercial' || evento.tipo_evento === 'protecao_global') {
        const contextoGid = String(p.contexto_global_id || evento.entidade_global_id || '')
        if (!contextoGid) {
          recibo.set('estado', 'pendente')
          recibo.set('resultado', JSON.stringify({ motivo: 'contexto_global_id ausente' }))
          try {
            $app.save(recibo)
          } catch (_) {}
          return e.json(200, {
            acao: 'pendente',
            recibo_id: recibo.id,
            motivo: 'contexto_global_id ausente',
          })
        }

        let alvo = null
        try {
          const ants = $app.findRecordsByFilter(
            'comercial_projetado',
            'contexto_global_id = {:c} && ambiente = {:a}',
            '',
            1,
            0,
            { c: contextoGid, a: ambienteLocal },
          )
          if (ants.length > 0) alvo = ants[0]
        } catch (_) {}

        if (!alvo) {
          const cCol = $app.findCollectionByNameOrId('comercial_projetado')
          alvo = new Record(cCol)
          alvo.set('contexto_global_id', contextoGid)
          alvo.set('ambiente', ambienteLocal)
          // Nasce BLOQUEADO? Não: nasce sem informação de bloqueio, e sem evento de proteção
          // o estado é "não bloqueado" — mas a ausência nunca desbloqueia alguém que já estava.
          alvo.set('bloqueio_global', false)
          criou = true
        }
        if (p.pessoa_global_id) alvo.set('pessoa_global_id', String(p.pessoa_global_id))

        if (evento.tipo_evento === 'estado_comercial' && p.primeira_abordagem_em) {
          // PRIMEIRA abordagem quer dizer primeira: se já existe data projetada, ela fica.
          const jaTem = String(alvo.getString('primeira_abordagem_em') || '')
          if (!jaTem) alvo.set('primeira_abordagem_em', String(p.primeira_abordagem_em))
        }

        if (evento.tipo_evento === 'protecao_global') {
          const bloqueio = p.bloqueio_global === true
          alvo.set('bloqueio_global', bloqueio)
          if (bloqueio) {
            // motivo é select: relacionamento | pedido_saida. Valor fora da lista derruba o save.
            const m = String(p.motivo || '')
            if (m === 'relacionamento' || m === 'pedido_saida') alvo.set('bloqueio_motivo', m)
          } else {
            alvo.set('bloqueio_motivo', '')
          }
        }

        alvo.set('comercial_revisao', revisaoEvento)
        alvo.set('fonte', String(evento.tipo_evento))
        $app.save(alvo)
        projecaoId = alvo.id
      }
    } catch (err) {
      recibo.set('estado', 'pendente')
      recibo.set('resultado', JSON.stringify({ erro: String(err).substring(0, 180) }))
      try {
        $app.save(recibo)
      } catch (_) {}
      return e.json(500, {
        acao: 'pendente',
        recibo_id: recibo.id,
        detalhe: 'falha ao projetar: ' + String(err).substring(0, 160),
      })
    }

    recibo.set('estado', 'aplicado')
    recibo.set(
      'resultado',
      JSON.stringify({ projecao: projecaoId, criou: criou, tipo: String(evento.tipo_evento) }),
    )
    try {
      $app.save(recibo)
    } catch (_) {}

    $app
      .logger()
      .info('sync: evento aplicado', 'evento', eventoId, 'tipo', String(evento.tipo_evento))

    return e.json(200, {
      acao: 'aplicar',
      recibo_id: recibo.id,
      projecao: projecaoId,
      criou: criou,
      revisao: revisaoEvento,
      detalhe: 'projeção comercial/proteção aplicada na Fábrica (somente leitura)',
    })
  },
  // SEM $apis.requireAuth(): a autenticação aqui é o token de serviço, validado acima.
)

// Saúde do canal: só admin lê.
routerAdd(
  'GET',
  '/backend/v1/sync/saude',
  (e) => {
    if (!e.auth) return e.unauthorizedError('Autenticação obrigatória')
    if (e.auth.getString('role') !== 'admin') return e.forbiddenError('Só admin vê a saúde')

    const configurado = String($secrets.get('SYNC_TOKEN_INTERAPP') || '').length > 0
    let todos = []
    try {
      todos = $app.findRecordsByFilter('sync_inbox', "id != ''", '-created', 2000, 0, {})
    } catch (_) {}

    const porEstado = {
      aplicado: 0,
      duplicado: 0,
      atrasado: 0,
      pendente: 0,
      conflito: 0,
      rejeitado: 0,
    }
    let ultimo = ''
    for (let i = 0; i < todos.length; i++) {
      const st = String(todos[i].getString('estado') || '')
      if (porEstado[st] !== undefined) porEstado[st]++
      const rec = String(todos[i].getString('recebido_em') || todos[i].getString('created') || '')
      if (rec && rec > ultimo) ultimo = rec
    }

    return e.json(200, {
      canal: 'fabrica_receptor',
      token_configurado: configurado,
      eventos_recebidos: todos.length,
      aguardando_aplicacao: porEstado.pendente,
      por_estado: porEstado,
      ultimo_recebimento: ultimo,
      em_dia: porEstado.pendente === 0 && porEstado.conflito === 0,
    })
  },
  $apis.requireAuth(),
)
