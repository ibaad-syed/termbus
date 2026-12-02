import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // agent worktrees live under .claude/ and carry their own copy of the suite
    exclude: [...configDefaults.exclude, '.claude/**'],
    // never read the developer's own agent types / pane marks
    env: {
      TERMBUS_AGENTS_FILE: '/nonexistent/termbus-tests/agents.json',
      TERMBUS_MARKS_FILE: '/nonexistent/termbus-tests/marks.json',
      TERMBUS_CONFIG_FILE: '/nonexistent/termbus-tests/config.json',
      // a one-seat install unless a test points these at a tmp dir
      TERMBUS_MACHINES_FILE: '/nonexistent/termbus-tests/machines.json',
      TERMBUS_MEMORY_FILE: '/nonexistent/termbus-tests/memory.json',
      TERMBUS_ORG_FILE: '/nonexistent/termbus-tests/org.json',
      TERMBUS_ENDPOINTS_FILE: '/nonexistent/termbus-tests/endpoints.json',
      // never read or write the developer's own Claude / Codex settings
      TERMBUS_CLAUDE_JSON: '/nonexistent/termbus-tests/claude.json',
      TERMBUS_CODEX_CONFIG: '/nonexistent/termbus-tests/codex-config.toml',
      // tests never act as a seat reached over SSH, even when run over SSH
      SSH_CONNECTION: '',
      TERMBUS_OSA_TIMEOUT_MS: '',
    },
  },
})
