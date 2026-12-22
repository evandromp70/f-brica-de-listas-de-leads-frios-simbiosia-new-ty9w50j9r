// SPEC-1-007 (task 0cda0d05): coleção de projeções comerciais na Fábrica — CA-1-007-02.
// O Funil é a AUTORIDADE de comercial/proteção; a Fábrica recebe a projeção em LEITURA
// (estado_comercial, protecao_global). Coleção própria (não toca empresas/listas legadas),
// escrita só por hook interno (regras de API nulas), leitura admin.
migrate(
  (app) => {
    const regraAdmin = "@request.auth.id != '' && @request.auth.role = 'admin'"

    if (!app.hasTable('comercial_projetado')) {
      const c = new Collection({
        name: 'comercial_projetado',
        type: 'base',
        listRule: regraAdmin,
        viewRule: regraAdmin,
        createRule: null,
        updateRule: null,
        deleteRule: null,
        fields: [
          { name: 'contexto_global_id', type: 'text', required: true },
          { name: 'pessoa_global_id', type: 'text' },
          { name: 'primeira_abordagem_em', type: 'date' },
          { name: 'bloqueio_global', type: 'bool' },
          { name: 'bloqueio_motivo', type: 'text' },
          { name: 'comercial_revisao', type: 'number', onlyInt: true },
          { name: 'fonte', type: 'text' },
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
          'CREATE UNIQUE INDEX idx_comercial_projetado ON comercial_projetado (contexto_global_id, ambiente)',
        ],
      })
      app.save(c)
    }
  },
  (app) => {
    try {
      app.delete(app.findCollectionByNameOrId('comercial_projetado'))
    } catch (_) {}
  },
)
