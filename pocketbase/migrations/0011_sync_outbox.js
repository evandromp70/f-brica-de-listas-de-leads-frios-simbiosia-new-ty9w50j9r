// SPEC-3-002 / F3-T05 — outbox da Fábrica (SYNC-IDA-VOLTA, lado de saída).
//
// Por que existe: a Fábrica é a fonte de verdade de cadastro/régua/notas. Até aqui ela não
// tinha como acumular o que precisa enviar: se o Funil estiver fora, o evento se perdia.
// O outbox é a fila durável — grava primeiro, envia depois. Se o outro lado cair, os eventos
// ficam `pendente` e entram uma única vez quando ele volta (é o que a F3-T07 vai reconciliar).
//
// Idempotência é do RECEPTOR (sync_inbox tem índice único em evento_id+origem+ambiente).
// Aqui o índice único é por (evento_id) para não enfileirar duas vezes o mesmo evento.
migrate(
  (app) => {
    if (!app.hasTable('sync_outbox')) {
      const regraAdmin = "@request.auth.id != '' && @request.auth.role = 'admin'"
      const c = new Collection({
        name: 'sync_outbox',
        type: 'base',
        listRule: regraAdmin,
        viewRule: regraAdmin,
        createRule: null, // só hooks internos ($app.save) escrevem
        updateRule: regraAdmin, // admin pode reprocessar
        deleteRule: null,
        fields: [
          { name: 'evento_id', type: 'text', required: true },
          {
            name: 'origem',
            type: 'select',
            required: true,
            maxSelect: 1,
            values: ['fabrica', 'funil'],
          },
          {
            name: 'ambiente',
            type: 'select',
            required: true,
            maxSelect: 1,
            values: ['teste', 'real'],
          },
          { name: 'tipo_evento', type: 'text', required: true },
          {
            name: 'dominio',
            type: 'select',
            required: true,
            maxSelect: 1,
            values: ['cadastro', 'catalogo', 'pontuacao', 'comercial', 'protecao', 'alias'],
          },
          { name: 'entidade_global_id', type: 'text' },
          { name: 'revisao', type: 'number', required: true, onlyInt: true },
          { name: 'payload_hash', type: 'text', required: true },
          { name: 'payload', type: 'json' },
          {
            name: 'estado',
            type: 'select',
            required: true,
            maxSelect: 1,
            values: ['pendente', 'enviado', 'falhou', 'esgotado'],
          },
          { name: 'tentativas', type: 'number', onlyInt: true },
          { name: 'proxima_tentativa', type: 'date' },
          { name: 'ultimo_erro', type: 'text' },
          { name: 'enviado_em', type: 'date' },
          { name: 'resposta', type: 'json' },
          { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
          { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
        ],
        indexes: [
          'CREATE UNIQUE INDEX idx_sync_outbox_evento ON sync_outbox (evento_id)',
          'CREATE INDEX idx_sync_outbox_estado ON sync_outbox (estado, proxima_tentativa)',
        ],
      })
      app.save(c)
    }
  },
  (app) => {
    try {
      app.delete(app.findCollectionByNameOrId('sync_outbox'))
    } catch (_) {}
  },
)
