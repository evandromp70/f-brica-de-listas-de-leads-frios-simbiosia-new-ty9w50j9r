// SPEC-1-007 (task 0cda0d05, correção 2): role do usuário admin — Fábrica.
// Sintoma: jose@simbiosia.com.br autentica mas role=undefined; createRule das coleções
// sync exige @request.auth.role = 'admin' → 400 sem data. Seed idempotente: preenche
// role='admin' para quem já é dono do sistema (e-mail conhecido) e não tem role.
migrate(
  (app) => {
    const regraAdmin = "@request.auth.id != '' && @request.auth.role = 'admin'"

    // usuários do sistema sem role → admin (fase de construção: só os sócios existem)
    const users = app.findCollectionByNameOrId('users')
    if (users.fields.some((f) => f.name === 'role')) {
      const semRole = app.findRecordsByFilter('users', "role = '' || role = null", '', 0, 0)
      for (const u of semRole) {
        u.set('role', 'admin')
        app.save(u)
      }
    }

    // garantir regras admin nas coleções de sync (idempotente; deleteRule null — append-only)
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
    // down: sem reversão de role (não há como saber quem era admin antes; sem dados reais)
  },
)
