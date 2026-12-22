// SPEC-1-001 levada à Fábrica (pré-condição da SPEC-1-007, task 199009b0):
// sistema_config (registro único, pausa ativa) + teste_despachos (observador de tentativas).
// Migração ADITIVA; um único migrate() por arquivo; bool sem required (PocketBase rejeita false).
migrate(
  (app) => {
    const regraAdmin = "@request.auth.id != '' && @request.auth.role = 'admin'"

    if (!app.hasTable('sistema_config')) {
      const collection = new Collection({
        name: 'sistema_config',
        type: 'base',
        listRule: regraAdmin,
        viewRule: regraAdmin,
        createRule: regraAdmin,
        updateRule: regraAdmin,
        deleteRule: null,
        fields: [
          {
            name: 'ambiente',
            type: 'select',
            required: true,
            values: ['teste', 'producao'],
            maxSelect: 1,
          },
          { name: 'pausa_geral', type: 'bool' },
          { name: 'envio_real_habilitado', type: 'bool' },
          { name: 'integracoes_externas_habilitadas', type: 'bool' },
          { name: 'fase_validada', type: 'number', onlyInt: true, min: 0 },
          { name: 'timezone', type: 'text', required: true },
          { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
          { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
        ],
        indexes: ['CREATE INDEX idx_sistema_config_ambiente ON sistema_config (ambiente)'],
      })
      app.save(collection)

      const record = new Record(collection)
      record.set('ambiente', 'teste')
      record.set('pausa_geral', true)
      record.set('envio_real_habilitado', false)
      record.set('integracoes_externas_habilitadas', false)
      record.set('fase_validada', 0)
      record.set('timezone', 'America/Sao_Paulo')
      app.save(record)
    }

    if (!app.hasTable('teste_despachos')) {
      const col = new Collection({
        name: 'teste_despachos',
        type: 'base',
        listRule: regraAdmin,
        viewRule: regraAdmin,
        createRule: null,
        updateRule: null,
        deleteRule: null,
        fields: [
          { name: 'correlation_id', type: 'text', required: true },
          { name: 'rota', type: 'text', required: true },
          {
            name: 'tipo',
            type: 'select',
            required: true,
            maxSelect: 1,
            values: ['ai', 'http', 'email', 'sync'],
          },
          { name: 'tentativas', type: 'number', onlyInt: true },
          { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
          { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
        ],
        indexes: ['CREATE INDEX idx_teste_despachos_corr ON teste_despachos (correlation_id)'],
      })
      app.save(col)
    }
  },
  (app) => {
    for (const nome of ['teste_despachos', 'sistema_config']) {
      try {
        app.delete(app.findCollectionByNameOrId(nome))
      } catch (_) {}
    }
  },
)
