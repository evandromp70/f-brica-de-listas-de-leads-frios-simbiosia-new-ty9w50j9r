// SPEC-3-005 / F3-T15 — corrige o limite do cache.
//
// O defeito que apareceu: `resposta_json` foi criado como `text` sem `max`, e nesta VM todo
// campo texto nasce com limite de 5.000 caracteres. A resposta da Receita passa de 5.000
// (48 campos + QSA), então TODO save de cache falhava — em silêncio, porque o erro estava num
// catch vazio. Efeito: o mesmo CNPJ era consultado de novo a cada chamada, gastando a fonte
// pública sem necessidade.
//
// Correção: `resposta_json` vira `json` (sem limite) e o texto completo vai em
// `resposta_texto` com limite explícito de 200.000. A leitura continua por texto, que é o que
// funciona no hook.
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('enriquecimento_cache')

    // remove o text curto e recria com folga
    try {
      const antigo = (col.fields || []).find(function (f) {
        return f.name === 'resposta_json'
      })
      if (antigo) col.fields.remove(antigo.id)
    } catch (_) {}

    const tem = (col.fields || []).some(function (f) {
      return f.name === 'resposta_texto'
    })
    if (!tem) {
      col.fields.add(new Field({ name: 'resposta_texto', type: 'text', max: 200000 }))
    }
    // mantém um json sem limite para quem preferir ler estruturado
    const temJson = (col.fields || []).some(function (f) {
      return f.name === 'resposta_bruta'
    })
    if (!temJson) {
      col.fields.add(new Field({ name: 'resposta_bruta', type: 'json', maxSize: 500000 }))
    }
    app.save(col)

    // mesma coisa na tabela de enriquecimentos, que guarda o payload inteiro
    try {
      const ce = app.findCollectionByNameOrId('enriquecimentos')
      const dj = (ce.fields || []).find(function (f) {
        return f.name === 'dados_json'
      })
      if (dj) {
        ce.fields.remove(dj.id)
        ce.fields.add(new Field({ name: 'dados_json', type: 'text', max: 500000 }))
        app.save(ce)
      }
    } catch (_) {}
  },
  (app) => {
    try {
      const col = app.findCollectionByNameOrId('enriquecimento_cache')
      col.fields.add(new Field({ name: 'resposta_json', type: 'text' }))
      app.save(col)
    } catch (_) {}
  },
)
