// SPEC-3-005 / F3-T15 — enriquecimento pela Receita (RECEITA-CNPJ).
//
// O que precisa existir e não existe:
//   1. Onde guardar o dado da Receita com FONTE e DATA por campo (RN-01: campo sem fonte não
//      grava).
//   2. Cache por CNPJ, para não consultar de novo 30 dias depois e não estourar limite.
//   3. Um lugar para o que falhou ficar PENDENTE e retomável, em vez de virar silêncio.
//
// Três coleções:
//
//   `enriquecimentos`        — uma linha por empresa enriquecida. Guarda o que veio, de qual
//                              fonte, quando, e o estado (aplicado / pendente / falhou).
//   `enriquecimento_cache`   — resposta bruta por CNPJ, com validade. Consulta repetida lê
//                              daqui em vez de bater na fonte pública.
//   `enriquecimento_lotes`   — o lote: quantas empresas, quantas ok, quantas pendentes,
//                              cobertura por campo. É o relatório que a SPEC pede.
migrate(
  (app) => {
    const regraAdmin = "@request.auth.id != ''"

    if (!app.hasTable('enriquecimentos')) {
      const c = new Collection({
        name: 'enriquecimentos',
        type: 'base',
        listRule: regraAdmin,
        viewRule: regraAdmin,
        createRule: null,
        updateRule: null,
        deleteRule: null,
        fields: [
          {
            name: 'empresa',
            type: 'relation',
            required: true,
            collectionId: app.findCollectionByNameOrId('empresas').id,
            maxSelect: 1,
          },
          { name: 'cnpj', type: 'text', required: true },
          // json guarda o valor; os campos `_fonte` dizem de onde veio e quando. RN-01:
          // dado sem fonte não é gravado no cadastro.
          { name: 'dados', type: 'json' },
          { name: 'dados_json', type: 'text' },
          { name: 'fonte', type: 'text' },
          { name: 'fonte_consultada_em', type: 'date' },
          {
            name: 'estado',
            type: 'select',
            required: true,
            maxSelect: 1,
            values: ['aplicado', 'pendente', 'falhou', 'parcial'],
          },
          { name: 'motivo_codigo', type: 'text' },
          { name: 'motivo', type: 'text' },
          { name: 'campos_preenchidos', type: 'json' },
          { name: 'campos_preenchidos_json', type: 'text' },
          { name: 'tentativas', type: 'number', onlyInt: true },
          { name: 'lote', type: 'text' },
          {
            name: 'ambiente',
            type: 'select',
            required: true,
            maxSelect: 1,
            values: ['teste', 'producao'],
          },
          { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
          { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
        ],
        indexes: [
          'CREATE UNIQUE INDEX idx_enriq_empresa ON enriquecimentos (empresa, fonte)',
          'CREATE INDEX idx_enriq_estado ON enriquecimentos (estado)',
        ],
      })
      app.save(c)
    }

    if (!app.hasTable('enriquecimento_cache')) {
      const c = new Collection({
        name: 'enriquecimento_cache',
        type: 'base',
        listRule: regraAdmin,
        viewRule: regraAdmin,
        createRule: null,
        updateRule: null,
        deleteRule: null,
        fields: [
          { name: 'cnpj', type: 'text', required: true },
          { name: 'fonte', type: 'text', required: true },
          { name: 'resposta', type: 'json' },
          { name: 'resposta_json', type: 'text' },
          { name: 'valido_ate', type: 'date' },
          {
            name: 'ambiente',
            type: 'select',
            required: true,
            maxSelect: 1,
            values: ['teste', 'producao'],
          },
          { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
          { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
        ],
        indexes: [
          'CREATE UNIQUE INDEX idx_cache_cnpj ON enriquecimento_cache (cnpj, fonte, ambiente)',
        ],
      })
      app.save(c)
    }

    if (!app.hasTable('enriquecimento_lotes')) {
      const c = new Collection({
        name: 'enriquecimento_lotes',
        type: 'base',
        listRule: regraAdmin,
        viewRule: regraAdmin,
        createRule: null,
        updateRule: null,
        deleteRule: null,
        fields: [
          { name: 'lote_id', type: 'text', required: true },
          {
            name: 'lista',
            type: 'relation',
            collectionId: app.findCollectionByNameOrId('listas').id,
            maxSelect: 1,
          },
          { name: 'fonte', type: 'text' },
          { name: 'total', type: 'number', onlyInt: true },
          { name: 'aplicados', type: 'number', onlyInt: true },
          { name: 'pendentes', type: 'number', onlyInt: true },
          { name: 'falhas', type: 'number', onlyInt: true },
          { name: 'cobertura', type: 'json' },
          { name: 'cobertura_json', type: 'text' },
          { name: 'custo_centavos', type: 'number', onlyInt: true },
          {
            name: 'estado',
            type: 'select',
            required: true,
            maxSelect: 1,
            values: ['rodando', 'concluido', 'parcial', 'interrompido'],
          },
          {
            name: 'ambiente',
            type: 'select',
            required: true,
            maxSelect: 1,
            values: ['teste', 'producao'],
          },
          { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
          { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
        ],
        indexes: ['CREATE UNIQUE INDEX idx_lote_id ON enriquecimento_lotes (lote_id)'],
      })
      app.save(c)
    }
  },
  (app) => {
    for (const nome of ['enriquecimento_lotes', 'enriquecimento_cache', 'enriquecimentos']) {
      try {
        app.delete(app.findCollectionByNameOrId(nome))
      } catch (_) {}
    }
  },
)
