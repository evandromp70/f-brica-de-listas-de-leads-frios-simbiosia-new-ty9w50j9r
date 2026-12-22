// SPEC-1-007 (task 0cda0d05, correção 2 — revisão): campo role na Fábrica.
// CAUSA RAIZ: a Fábrica (template original) nunca teve role na coleção users — a 0009
// não achou o campo e o seed não rodou. Cria o select role (admin/vendedor) idempotente
// e preenche 'admin' para usuários sem role (fase de construção: só os sócios existem).
migrate(
  (app) => {
    const regraAdmin = "@request.auth.id != '' && @request.auth.role = 'admin'"

    const users = app.findCollectionByNameOrId('users')
    if (!users.fields.some((f) => f.name === 'role')) {
      users.fields.add(
        new SelectField({ name: 'role', maxSelect: 1, values: ['admin', 'vendedor'] }),
      )
      app.save(users)
    }

    const semRole = app.findRecordsByFilter('users', "role = '' || role = null", '', 0, 0)
    for (const u of semRole) {
      u.set('role', 'admin')
      app.save(u)
    }

    // regras admin nas coleções de sync (idempotente; deleteRule null — append-only)
    for (const nome of ['sync_inbox', 'sync_mapeamentos', 'aliases_identidade']) {
      try {
        const c = app.findCollectionByNameOrId(nome)
        c.createRule = regraAdmin
        c.updateRule = regraAdmin
        c.listRule = c.listRule || regraAdmin
        c.viewRule = c.viewRule || regraAdmin
        app.save(c)
      } catch (_) {}
    }
  },
  (app) => {
    try {
      const users = app.findCollectionByNameOrId('users')
      const f = users.fields.find((x) => x.name === 'role')
      if (f) users.fields.remove(f.id)
      app.save(users)
    } catch (_) {}
  },
)
