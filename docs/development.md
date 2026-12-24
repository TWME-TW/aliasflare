[← README](../README.md)

# Development

```bash
npm install
npm run check
cp .dev.vars.example .dev.vars && npm run db:migrate:local && npm run dev
```

To skip reading the setup code from the logs, uncomment `SETUP_CODE` in `.dev.vars`.

Translations live in `src/locales/`. A test fails if any language misses a key or a placeholder.

## Demo site

The demo is at <https://twme-tw.github.io/aliasflare/>. `npm run demo` saves the dashboard's pages, made by the real code from made-up data, as plain files in `demo/dist`. There is no server behind them: visitors can look around in every language, and whatever they try to change only says that this is a demo. The **Demo** workflow publishes them with GitHub Pages after a change on `main`, once Pages is turned on for the repository (Settings → Pages → Source: GitHub Actions).
