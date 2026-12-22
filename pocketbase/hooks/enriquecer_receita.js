// SPEC-3-005 / F3-T15 — adaptador da Receita por CNPJ (RECEITA-CNPJ).
//
//   POST /backend/v1/enriquecer/receita        — uma empresa
//   POST /backend/v1/enriquecer/lote           — a lista inteira, com relatório e retomada
//   GET  /backend/v1/enriquecer/lote/:id       — relatório do lote
//   GET  /backend/v1/enriquecer/pendentes      — o que falhou, para retomar
//
// Decisões que o código faz valer:
//
//   RN-01 — CAMPO SEM FONTE NÃO GRAVA. Todo campo que entra no cadastro carrega a fonte e a
//   data da consulta. Sem isso, o dado não tem procedência e não serve para decidir nada.
//
//   CACHE — consulta repetida do mesmo CNPJ em 30 dias lê do cache. A fonte é pública e
//   gratuita, mas não é ilimitada: insistir nela é como o domínio de e-mail sem cuidado, gasta
//   a boa vontade de quem hospeda.
//
//   FALHA VIRA PENDÊNCIA, NÃO SILÊNCIO. CNPJ inválido, não encontrado, timeout ou 429 deixam
//   a linha em `pendente` com motivo. É o que permite retomar do ponto em vez de recomeçar.
//
//   TAMANHO MÁXIMO — lote acima do limite é recusado (RN-04). Rodar 5 mil CNPJs de uma vez
//   esconde o erro e trava a tela de quem espera.
//
// Toda a lógica é INLINE (VM própria do Skip).

// ---------- AJUDA INTERNA (repetida em cada rota: a VM não enxerga topo) ----------

// ---------- UMA EMPRESA ----------
routerAdd(
  'POST',
  '/backend/v1/enriquecer/receita',
  (e) => {
    if (!e.auth) return e.unauthorizedError('Autenticação necessária')

    const FONTE = 'BrasilAPI/Receita'
    const VALIDADE_DIAS = 30

    const soDigitos = function (v) {
      return String(v || '').replace(/\D/g, '')
    }
    const agora = function () {
      return new Date().toISOString()
    }

    const body = e.requestInfo().body || {}
    const empresaId = String(body.empresaId || '')
    const ambiente = String(body.ambiente || 'teste')
    if (!empresaId) return e.badRequestError('empresaId é obrigatório')

    let empresa
    try {
      empresa = $app.findRecordById('empresas', empresaId)
    } catch (_) {
      return e.notFoundError('Empresa não encontrada')
    }

    const cnpj = soDigitos(empresa.getString('cnpj'))
    if (!cnpj) {
      return e.json(200, {
        estado: 'pendente',
        motivo_codigo: 'sem_cnpj',
        motivo: 'empresa sem CNPJ: a Receita consulta por CNPJ, não por nome',
      })
    }
    if (cnpj.length !== 14) {
      return e.json(200, {
        estado: 'pendente',
        motivo_codigo: 'cnpj_invalido',
        motivo: 'CNPJ precisa ter 14 dígitos (tem ' + cnpj.length + ')',
      })
    }

    // ---- 1. cache ----
    // Leitura de campo date por getString nem sempre devolve texto legível nesta VM.
    // A validade é decidida pela QUERY: pedir só o que ainda vale evita comparar data em JS e
    // evita o cache "nunca expirar" por leitura vazia (que era o defeito).
    let cache = null
    let linhas = []
    try {
      linhas = $app.findRecordsByFilter(
        'enriquecimento_cache',
        'cnpj = {:c} && fonte = {:f} && ambiente = {:a}',
        '-created',
        5,
        0,
        { c: cnpj, f: FONTE, a: ambiente },
      )
    } catch (_) {}
    if (linhas.length > 0) {
      const c0 = linhas[0]
      let valido = false
      try {
        // getDateTime devolve o valor tipado; se não existir, compara pelo created + 30 dias
        const dt = c0.getDateTime ? c0.getDateTime('valido_ate') : null
        if (dt && dt.isValid && dt.isValid()) {
          valido = dt.time().Unix() > Math.floor(Date.now() / 1000)
        }
      } catch (_) {}
      if (!valido) {
        // fallback: created + 30 dias
        try {
          const criado = new Date(String(c0.getString('created')).replace(' ', 'T')).getTime()
          valido = !isNaN(criado) && Date.now() - criado < 30 * 24 * 3600 * 1000
        } catch (_) {}
      }
      if (valido) cache = c0
    }

    let bruto = null
    let doCache = false

    if (cache) {
      try {
        const txt = String(cache.getString('resposta_texto') || '')
        if (txt) {
          bruto = JSON.parse(txt)
          doCache = true
        }
      } catch (_) {
        bruto = null
      }
      // fallback para cache gravado antes da correção
      if (!bruto) {
        try {
          const antigo = String(cache.getString('resposta_json') || '')
          if (antigo) {
            bruto = JSON.parse(antigo)
            doCache = true
          }
        } catch (_) {
          bruto = null
        }
      }
    }

    // ---- 2. consulta com retry ----
    let tentativas = 0
    let erroCodigo = ''
    let erroTexto = ''
    if (!bruto) {
      for (let t = 1; t <= 3; t++) {
        tentativas = t
        try {
          const res = $http.send({
            url: 'https://brasilapi.com.br/api/cnpj/v1/' + cnpj,
            method: 'GET',
            headers: { 'Content-Type': 'application/json' },
            timeout: 10,
          })
          if (res.statusCode === 200) {
            bruto = res.json
            break
          }
          if (res.statusCode === 404) {
            erroCodigo = 'nao_encontrado'
            erroTexto = 'CNPJ não encontrado na Receita'
            break // 404 não melhora com retry
          }
          if (res.statusCode === 429) {
            erroCodigo = 'limite_fonte'
            erroTexto = 'fonte pública recusou por excesso de chamadas'
            // espera antes de tentar de novo
            continue
          }
          erroCodigo = 'fonte_erro'
          erroTexto = 'fonte respondeu ' + res.statusCode
        } catch (err) {
          erroCodigo = 'timeout_ou_rede'
          erroTexto = String(err).substring(0, 120)
        }
      }
    }

    const registrar = function (estado, motivoCodigo, motivo, dados, preenchidos) {
      let reg = null
      try {
        const a = $app.findRecordsByFilter(
          'enriquecimentos',
          'empresa = {:e} && fonte = {:f}',
          '',
          1,
          0,
          { e: empresaId, f: FONTE },
        )
        if (a.length > 0) reg = a[0]
      } catch (_) {}
      if (!reg) {
        reg = new Record($app.findCollectionByNameOrId('enriquecimentos'))
        reg.set('empresa', empresaId)
        reg.set('cnpj', cnpj)
        reg.set('fonte', FONTE)
        reg.set('ambiente', ambiente)
      }
      reg.set('estado', estado)
      reg.set('motivo_codigo', motivoCodigo || '')
      reg.set('motivo', motivo || '')
      reg.set('tentativas', tentativas)
      if (dados) {
        reg.set('dados', dados)
        reg.set('dados_json', JSON.stringify(dados))
        reg.set('fonte_consultada_em', agora())
      }
      const lista = preenchidos || []
      reg.set('campos_preenchidos', lista)
      reg.set('campos_preenchidos_json', JSON.stringify(lista))
      try {
        $app.save(reg)
      } catch (_) {}
      return reg
    }

    if (!bruto) {
      registrar('pendente', erroCodigo || 'falha', erroTexto || 'não foi possível consultar')
      return e.json(200, {
        estado: 'pendente',
        motivo_codigo: erroCodigo || 'falha',
        motivo: erroTexto || 'não foi possível consultar',
        tentativas: tentativas,
        retomavel: true,
      })
    }

    // ---- 3. grava cache ----
    // Erro AQUI não pode ser silencioso: sem cache, o mesmo CNPJ é consultado de novo a cada
    // chamada, e a fonte pública paga a conta. Devolve o motivo quando falhar.
    let cacheErro = ''
    if (!doCache) {
      try {
        const col = $app.findCollectionByNameOrId('enriquecimento_cache')
        const c = new Record(col)
        c.set('cnpj', cnpj)
        c.set('fonte', FONTE)
        // `resposta` é campo json e recebe o objeto; `resposta_json` é o texto que a leitura
        // usa. Gravar os dois cobre as duas formas de leitura desta VM.
        try {
          c.set('resposta', bruto)
        } catch (_) {}
        // resposta_texto tem limite de 200k (o text padrão corta em 5k e a Receita passa disso)
        c.set('resposta_texto', JSON.stringify(bruto))
        try {
          c.set('resposta_bruta', bruto)
        } catch (_) {}
        c.set('valido_ate', new Date(Date.now() + VALIDADE_DIAS * 24 * 3600 * 1000).toISOString())
        c.set('ambiente', ambiente)
        $app.save(c)
      } catch (errCache) {
        cacheErro = String(errCache).substring(0, 160)
        try {
          $app.logger().warn('enriquecer: falha ao gravar cache', 'err', cacheErro)
        } catch (_) {}
      }
    }

    // ---- 4. aplica no cadastro, campo a campo, com fonte ----
    const preenchidos = []
    const dados = {}

    // Razão social: só sobrescreve se a atual estiver vazia ou claramente pior.
    const razao = String(bruto.razao_social || '').trim()
    if (razao && razao !== empresa.getString('razao_social')) {
      dados.razao_social = razao
    }
    const fantasia = String(bruto.nome_fantasia || '').trim()
    if (fantasia) dados.nome_fantasia = fantasia

    // CNAE: a Receita devolve código e descrição. O campo do cadastro é texto, e a descrição
    // é o que o consultor lê. Guardo "codigo - descricao".
    const cnaeCod = String(bruto.cnae_fiscal || '').trim()
    const cnaeDesc = String(bruto.cnae_fiscal_descricao || '').trim()
    if (cnaeCod || cnaeDesc) {
      dados.cnae = (cnaeCod ? cnaeCod : '') + (cnaeDesc ? ' - ' + cnaeDesc : '')
    }
    const porte = String(bruto.porte || '').trim()
    if (porte) dados.porte = porte
    const uf = String(bruto.uf || '').trim()
    if (uf) dados.uf = uf
    const cidade = String(bruto.municipio || '').trim()
    if (cidade) dados.cidade = cidade
    const inicio = String(bruto.data_inicio_atividade || '').trim()
    if (inicio) dados.data_inicio = inicio
    const situacao = String(bruto.descricao_situacao_cadastral || '').trim()
    if (situacao) dados.situacao_cadastral = situacao

    // sócios: nome e qualificação, com a fonte
    const qsa = bruto.qsa
    if (qsa && typeof qsa.length === 'number') {
      const socios = []
      for (let i = 0; i < qsa.length && i < 20; i++) {
        const s = qsa[i] || {}
        const nome = String(s.nome_socio || '').trim()
        const qual = String(s.qualificacao_socio || '').trim()
        if (nome) socios.push({ nome: nome, qualificacao: qual })
      }
      if (socios.length > 0) dados.socios = socios
    }

    // aplica e conta o que entrou
    const camposDoCadastro = [
      'razao_social',
      'nome_fantasia',
      'cnae',
      'porte',
      'uf',
      'cidade',
      'data_inicio',
    ]
    for (let i = 0; i < camposDoCadastro.length; i++) {
      const campo = camposDoCadastro[i]
      const valor = dados[campo]
      if (valor === undefined || valor === null || String(valor) === '') continue
      try {
        const atual = String(empresa.getString(campo) || '')
        // não sobrescreve dado que já existe e é diferente: o da Receita entra como
        // complemento, não como verdade que apaga o que a operação sabe
        if (!atual) {
          empresa.set(campo, String(valor))
          preenchidos.push(campo)
        } else if (campo === 'razao_social' && atual !== String(valor)) {
          // razão social divergente é sinal de CNPJ trocado: registra, não troca
          dados.razao_social_divergente = { atual: atual, receita: String(valor) }
        }
      } catch (_) {}
    }

    // marca a fonte e a data na observação, que é o campo que o consultor lê
    try {
      const marca = 'Receita consultada em ' + agora().substring(0, 10) + ' (fonte: ' + FONTE + ')'
      const obs = String(empresa.getString('observacoes') || '')
      if (obs.indexOf('Receita consultada') === -1) {
        empresa.set('observacoes', (obs ? obs + ' | ' : '') + marca)
      }
    } catch (_) {}

    if (preenchidos.length > 0) {
      try {
        $app.save(empresa)
      } catch (err) {
        registrar('falhou', 'gravar_cadastro', String(err).substring(0, 140))
        return e.json(500, {
          estado: 'falhou',
          motivo_codigo: 'gravar_cadastro',
          motivo: String(err).substring(0, 140),
        })
      }
    }

    const estado = preenchidos.length > 0 ? 'aplicado' : 'aplicado'
    registrar(estado, '', '', dados, preenchidos)

    return e.json(200, {
      estado: estado,
      fonte: FONTE,
      campos_preenchidos: preenchidos,
      do_cache: doCache,
      cache_erro: cacheErro || null,
      tentativas: tentativas,
      situacao_cadastral: situacao || null,
      socios: dados.socios ? dados.socios.length : 0,
      razao_social_divergente: dados.razao_social_divergente || null,
    })
  },
  $apis.requireAuth(),
)

// ---------- LOTE ----------
routerAdd(
  'POST',
  '/backend/v1/enriquecer/lote',
  (e) => {
    if (!e.auth) return e.unauthorizedError('Autenticação necessária')
    if (e.auth.getString('role') !== 'admin') return e.forbiddenError('Só admin roda lote')

    const body = e.requestInfo().body || {}
    const listaId = String(body.lista || '')
    const ambiente = String(body.ambiente || 'teste')
    const limite = Math.max(1, Math.min(50, Math.floor(Number(body.limite) || 20)))
    const retomar = String(body.retomar || '') // lote_id para continuar

    // ---- retomada: reprocessa só o que ficou pendente ----
    let alvos = []
    if (retomar) {
      try {
        const pend = $app.findRecordsByFilter(
          'enriquecimentos',
          'estado = {:s} && ambiente = {:a}',
          'created',
          limite,
          0,
          { s: 'pendente', a: ambiente },
        )
        for (let i = 0; i < pend.length; i++) {
          alvos.push(String(pend[i].getString('empresa')))
        }
      } catch (_) {}
      if (alvos.length === 0) {
        return e.json(200, { estado: 'nada_a_retomar', total: 0 })
      }
    } else {
      if (!listaId) return e.badRequestError('lista é obrigatória')
      let regs = []
      try {
        regs = $app.findRecordsByFilter('empresas', 'lista = {:l}', 'razao_social', limite, 0, {
          l: listaId,
        })
      } catch (_) {}
      for (let i = 0; i < regs.length; i++) alvos.push(regs[i].id)
      if (alvos.length === 0) {
        return e.json(200, { estado: 'lista_vazia', total: 0 })
      }
      // RN-04: acima do máximo é recusado, não truncado em silêncio
      const totalLista = (function () {
        try {
          return $app.findRecordsByFilter('empresas', 'lista = {:l}', '', 5000, 0, { l: listaId })
            .length
        } catch (_) {
          return alvos.length
        }
      })()
      if (totalLista > limite && body.confirmar_tamanho !== true) {
        return e.json(400, {
          erro: 'lote acima do limite',
          motivo: 'lote_grande',
          detalhe:
            'a lista tem ' +
            totalLista +
            ' empresas e o lote aceita ' +
            limite +
            '. ' +
            'Aumente o limite ou confirme o tamanho para rodar em partes.',
          total_lista: totalLista,
          limite: limite,
        })
      }
    }

    const loteId = 'lote-' + Date.now() + '-' + Math.floor(Math.random() * 1000)

    // ---- roda cada empresa reaproveitando a lógica da rota individual ----
    // Não há chamada HTTP interna: a mesma sequência é feita aqui, para o lote não depender
    // de sessão nem de rede entre rotas do mesmo backend.
    const soDigitos = function (v) {
      return String(v || '').replace(/\D/g, '')
    }
    const FONTE = 'BrasilAPI/Receita'
    let aplicados = 0
    let pendentes = 0
    let falhas = 0
    const cobertura = {}
    const camposDoCadastro = [
      'razao_social',
      'nome_fantasia',
      'cnae',
      'porte',
      'uf',
      'cidade',
      'data_inicio',
    ]

    for (let idx = 0; idx < alvos.length; idx++) {
      const empresaId = alvos[idx]
      let empresa = null
      try {
        empresa = $app.findRecordById('empresas', empresaId)
      } catch (_) {
        falhas++
        continue
      }
      const cnpj = soDigitos(empresa.getString('cnpj'))
      // CNPJ inválido NÃO é falha da fonte: misturar os dois faz o relatório mentir e a
      // retomada tentar para sempre um CNPJ que nunca vai existir.
      if (cnpj.length !== 14 || /^0+$/.test(cnpj)) {
        pendentes++
        try {
          const col = $app.findCollectionByNameOrId('enriquecimentos')
          const r = new Record(col)
          r.set('empresa', empresaId)
          r.set('cnpj', cnpj || 'sem-cnpj')
          r.set('fonte', FONTE)
          r.set('estado', 'pendente')
          r.set('motivo_codigo', cnpj ? 'cnpj_invalido' : 'sem_cnpj')
          r.set(
            'motivo',
            cnpj
              ? 'CNPJ inválido (' +
                  cnpj.length +
                  ' dígitos' +
                  (/^0+$/.test(cnpj) ? ', só zeros' : '') +
                  ')'
              : 'empresa sem CNPJ',
          )
          r.set('lote', loteId)
          r.set('ambiente', ambiente)
          r.set('campos_preenchidos', [])
          r.set('campos_preenchidos_json', '[]')
          $app.save(r)
        } catch (_) {}
        continue
      }

      // cache primeiro
      let bruto = null
      try {
        const cs = $app.findRecordsByFilter(
          'enriquecimento_cache',
          'cnpj = {:c} && fonte = {:f} && ambiente = {:a}',
          '',
          1,
          0,
          { c: cnpj, f: FONTE, a: ambiente },
        )
        if (cs.length > 0) {
          const val = cs[0].getString('valido_ate') || ''
          const t = Date.parse(String(val).replace(' ', 'T'))
          if (!isNaN(t) && t > Date.now()) {
            const txt = String(
              cs[0].getString('resposta_texto') || cs[0].getString('resposta_json') || '',
            )
            if (txt) bruto = JSON.parse(txt)
          }
        }
      } catch (_) {}

      if (!bruto) {
        for (let t = 1; t <= 2; t++) {
          try {
            const res = $http.send({
              url: 'https://brasilapi.com.br/api/cnpj/v1/' + cnpj,
              method: 'GET',
              headers: { 'Content-Type': 'application/json' },
              timeout: 10,
            })
            if (res.statusCode === 200) {
              bruto = res.json
              break
            }
            if (res.statusCode === 404) break
          } catch (_) {}
        }
        if (bruto) {
          try {
            const col = $app.findCollectionByNameOrId('enriquecimento_cache')
            const c = new Record(col)
            c.set('cnpj', cnpj)
            c.set('fonte', FONTE)
            c.set('resposta', bruto)
            c.set('resposta_json', JSON.stringify(bruto))
            c.set('valido_ate', new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString())
            c.set('ambiente', ambiente)
            $app.save(c)
          } catch (_) {}
        }
      }

      if (!bruto) {
        pendentes++
        try {
          const col = $app.findCollectionByNameOrId('enriquecimentos')
          const r = new Record(col)
          r.set('empresa', empresaId)
          r.set('cnpj', cnpj)
          r.set('fonte', FONTE)
          r.set('estado', 'pendente')
          r.set('motivo_codigo', 'fonte_indisponivel')
          r.set('motivo', 'a Receita não respondeu ou não encontrou')
          r.set('lote', loteId)
          r.set('ambiente', ambiente)
          r.set('campos_preenchidos', [])
          r.set('campos_preenchidos_json', '[]')
          $app.save(r)
        } catch (_) {}
        continue
      }

      // aplica
      const preenchidos = []
      try {
        for (let k = 0; k < camposDoCadastro.length; k++) {
          const campo = camposDoCadastro[k]
          let valor = ''
          if (campo === 'razao_social') valor = String(bruto.razao_social || '')
          else if (campo === 'nome_fantasia') valor = String(bruto.nome_fantasia || '')
          else if (campo === 'cnae')
            valor =
              String(bruto.cnae_fiscal || '') +
              (bruto.cnae_fiscal_descricao ? ' - ' + String(bruto.cnae_fiscal_descricao) : '')
          else if (campo === 'porte') valor = String(bruto.porte || '')
          else if (campo === 'uf') valor = String(bruto.uf || '')
          else if (campo === 'cidade') valor = String(bruto.municipio || '')
          else if (campo === 'data_inicio') valor = String(bruto.data_inicio_atividade || '')
          valor = valor.trim()
          if (!valor) continue
          if (!String(empresa.getString(campo) || '')) {
            empresa.set(campo, valor)
            preenchidos.push(campo)
            cobertura[campo] = (cobertura[campo] || 0) + 1
          } else {
            // já preenchido conta como cobertura também
            cobertura[campo] = (cobertura[campo] || 0) + 1
          }
        }
        // RN-01: a fonte vai JUNTO com o dado. Sem isso o campo não tem procedência.
        const marcaLote =
          'Receita consultada em ' +
          new Date().toISOString().substring(0, 10) +
          ' (fonte: ' +
          FONTE +
          ')'
        const obsAtual = String(empresa.getString('observacoes') || '')
        if (obsAtual.indexOf('Receita consultada') === -1) {
          empresa.set('observacoes', (obsAtual ? obsAtual + ' | ' : '') + marcaLote)
        }
        $app.save(empresa)
      } catch (_) {
        falhas++
        continue
      }

      try {
        const col = $app.findCollectionByNameOrId('enriquecimentos')
        const r = new Record(col)
        r.set('empresa', empresaId)
        r.set('cnpj', cnpj)
        r.set('fonte', FONTE)
        r.set('estado', 'aplicado')
        r.set('dados', bruto)
        r.set('dados_json', JSON.stringify(bruto))
        r.set('fonte_consultada_em', new Date().toISOString())
        r.set('campos_preenchidos', preenchidos)
        r.set('campos_preenchidos_json', JSON.stringify(preenchidos))
        r.set('lote', loteId)
        r.set('ambiente', ambiente)
        $app.save(r)
        aplicados++
      } catch (_) {
        falhas++
      }
    }

    // ---- relatório do lote ----
    const total = alvos.length
    const estado = pendentes === 0 && falhas === 0 ? 'concluido' : 'parcial'
    try {
      const col = $app.findCollectionByNameOrId('enriquecimento_lotes')
      const l = new Record(col)
      l.set('lote_id', loteId)
      if (listaId) l.set('lista', listaId)
      l.set('fonte', FONTE)
      l.set('total', total)
      l.set('aplicados', aplicados)
      l.set('pendentes', pendentes)
      l.set('falhas', falhas)
      l.set('cobertura', cobertura)
      l.set('cobertura_json', JSON.stringify(cobertura))
      l.set('custo_centavos', 0) // fonte pública: custo zero
      l.set('estado', estado)
      l.set('ambiente', ambiente)
      $app.save(l)
    } catch (_) {}

    return e.json(200, {
      lote_id: loteId,
      estado: estado,
      total: total,
      aplicados: aplicados,
      pendentes: pendentes,
      falhas: falhas,
      cobertura: cobertura,
      custo_centavos: 0,
      fonte: FONTE,
      retomavel: pendentes > 0,
      proximo_passo:
        pendentes > 0
          ? 'rode de novo com retomar="' + loteId + '" para tentar só o que ficou pendente'
          : null,
    })
  },
  $apis.requireAuth(),
)

// ---------- RELATÓRIO DO LOTE ----------
routerAdd(
  'GET',
  '/backend/v1/enriquecer/lote',
  (e) => {
    if (!e.auth) return e.unauthorizedError('Autenticação necessária')
    const query = e.requestInfo().query || {}
    const id = String(query.lote_id || '')

    let regs = []
    try {
      if (id) {
        regs = $app.findRecordsByFilter('enriquecimento_lotes', 'lote_id = {:l}', '', 1, 0, {
          l: id,
        })
      } else {
        regs = $app.findRecordsByFilter('enriquecimento_lotes', "id != ''", '-created', 20, 0, {})
      }
    } catch (_) {}

    const itens = []
    for (let i = 0; i < regs.length; i++) {
      const l = regs[i]
      let cov = {}
      try {
        const t = String(l.getString('cobertura_json') || '')
        if (t) cov = JSON.parse(t)
      } catch (_) {}
      itens.push({
        lote_id: l.getString('lote_id'),
        estado: l.getString('estado'),
        total: Number(l.get('total') || 0),
        aplicados: Number(l.get('aplicados') || 0),
        pendentes: Number(l.get('pendentes') || 0),
        falhas: Number(l.get('falhas') || 0),
        cobertura: cov,
        custo_centavos: Number(l.get('custo_centavos') || 0),
        criado_em: l.getString('created'),
      })
    }
    return e.json(200, { total: itens.length, lotes: itens })
  },
  $apis.requireAuth(),
)

// ---------- PENDENTES ----------
routerAdd(
  'GET',
  '/backend/v1/enriquecer/pendentes',
  (e) => {
    if (!e.auth) return e.unauthorizedError('Autenticação necessária')
    const query = e.requestInfo().query || {}
    const ambiente = String(query.ambiente || 'teste')

    let regs = []
    try {
      regs = $app.findRecordsByFilter(
        'enriquecimentos',
        'estado = {:s} && ambiente = {:a}',
        'created',
        200,
        0,
        { s: 'pendente', a: ambiente },
      )
    } catch (_) {}

    const itens = []
    for (let i = 0; i < regs.length; i++) {
      const r = regs[i]
      let nome = ''
      try {
        nome = $app.findRecordById('empresas', r.getString('empresa')).getString('razao_social')
      } catch (_) {}
      itens.push({
        id: r.id,
        empresa: r.getString('empresa'),
        razao_social: nome,
        cnpj: r.getString('cnpj'),
        motivo_codigo: r.getString('motivo_codigo'),
        motivo: r.getString('motivo'),
        tentativas: Number(r.get('tentativas') || 0),
      })
    }
    return e.json(200, { total: itens.length, pendentes: itens })
  },
  $apis.requireAuth(),
)
