# Changelog

English release notes. The same entries in Chinese are in `CHANGELOG.md`.

## 0.2.36 - 2026-12-15

- A model that declares no input types (such as TokensAPI's new router model `auto`) now reads images itself by default instead of having the vision model turn them into text first. Models that declare text-only input, known text-only models, and any image handling you chose on the Models settings page keep their handling.
- Safety net: if such a model answers that it does not support images, the plugin has the vision model read the picture and sends the request once more, so the error never reaches you; after that, that model's images go through the vision model straight away (until the app restarts).
- `auto` appears in the model menu and can be selected. It uses the context and output limits TokensAPI publishes, and 256K context / 32K output when none are published. Switching between `auto` and other models in a conversation keeps the context bar on the current model's own size, and opening such a conversation does not freeze.
- Picking a model in the composer no longer records an image handling mode for an undeclared model; only a choice made on the settings page is recorded.
- On the first start after the update, the "vision model reads images first" handling that earlier versions recorded on their own for undeclared models (such as glm-5.3) is cleared once, so those models read images themselves. The old records cannot tell a choice made on the settings page from an automatic one, so all of them are cleared; if a model really needs the vision model, choose it again on the settings page after updating and it stays.
- `auto` is now on the built-in list of models that read images (verified on 2026-12-14), so it no longer relies on the "undeclared means image-capable" default. Only the exact name `auto` matches; no other model is caught by it.
- Which models TokensCowork shows is now decided by the market's model management: with every model-list refresh the plugin reads the display rules from the market with your TokensAPI key (5 s timeout); when they cannot be read the last rules read stay in force, and before any the built-in default applies. Besides GPT and Codex, the built-in default now also hides models whose names start with Claude; the market's rules can show them again or hide other models. Models that cannot hold a conversation (embedding, speech, image generation, moderation, OCR and the like) are still never shown. The `allowGptModels: true` plugin setting still shows GPT whatever the rules say, and the `marketBaseURL` plugin setting changes the market address. A model in use that the rules hide is replaced by the default model, with the notice that it is not available in TokensCowork.


## 0.2.35 - 2026-12-14

- Fix: opening a conversation whose model differs from the default one (for example one answered by deepseek-v4.1-flash and then continued on qwen3.8-flash-next) and then its Trajectory page could freeze the window until a reload. Every change to the session list made the plugin check that conversation's model again, and the check itself changed the session list, so it never stopped. A conversation that already has its own model is now checked once and keeps that model; a conversation without a choice still gets the default model. This holds on DSH 0.2.1 and 0.2.3 alike.

## 0.2.34 - 2026-12-11

- One version now serves both DSH 0.2.1 (TokensCowork 0.7) and DSH 0.2.3 (the new base). The 0.2.33 context fix (a model TokensAPI does not size gets 256K instead of the main model's 1M) holds on DSH 0.2.3 as well, and DSH 0.2.3's own 1M default no longer reaches those models.
- The TokensAPI routes (the managed route and the built-in static route) declare `defaultMaxTokens: 32768`. Since DSH 0.2.2 a model without an output limit is requested at 128K, above what TokensAPI accepts; DSH 0.2.1 already defaulted to 32K, so nothing changes there.
- With paste-to-path switched off (`pasteToPath: false`, as TokensCowork ships it), `/modlens/paste` answers "off" instead of 404, so the page no longer logs a failed request. It still accepts no image.
- On DSH 0.2.3, model requests carry `X-Session-Id` (the session id) through 0.2.3's `llm-pi-ai/request-headers` hook: conversation, compaction and title calls carry it, model discovery does not; a header the route configures itself wins, and an invalid value is left out. DSH 0.2.1 has no such hook; TokensCowork 0.7.x keeps adding it with a build overlay.
- The Models settings page no longer depends on the start-up status request. When the Host was busy starting (on DSH 0.2.3 the first plugin listing can hold it for over ten seconds) that request timed out and the page never appeared until a reload. Now the page is there at once, shows "Loading model settings..." until the status arrives, says why and offers Retry when it fails, and retries on its own after 2, 5, 10 and then every 30 seconds.

## 0.2.33 - 2026-12-11

- Fix: with an account that has the 1M context enabled and deepseek-v4.1-flash as the main model, switching to another model (qwen3.8-flash-next, glm-5.3-flash, hy4-flash, Claude, GPT and others) still showed a 1M context and compacted as if it had one, so a conversation could outgrow that model's real context length.
  - A model whose context length TokensAPI returns uses that value; any other model uses 256K.
  - The main model's context length no longer applies to other models. After a switch in a conversation, the context meter and compaction follow the selected model.
  - A 1M default saved earlier is corrected automatically, with nothing to do by hand.

## 0.2.32 - 2026-12-03

- Models TokensAPI adds or retires reach the model menu without a restart. Nothing polls: the model list is fetched again on demand — the settings page's refresh, a settings-page read that finds the list older than 10 minutes, or a message that fails because its model was retired. An unchanged list writes no setting.
- After a message to a retired model fails, the plugin switches to the default model and says "Model A is no longer available; switched to B." That message still fails; the next one uses the new model.
- The default main model is now `deepseek-v4.1-flash`. It reads images itself, so images no longer go through the vision bridge. Users who already chose a model keep it.

## 0.2.31 - 2026-11-18

- A failed image read is retried twice automatically, and failures are no longer cached.

## 0.2.30 - 2026-11-10

- OCR models (such as `deepseek-ocr`) are kept out of every model list.

## 0.2.29 - 2026-11-03

- A model TokensAPI no longer offers is replaced by the default, with a notice, instead of failing every message.
- `deepseek-v4-flash-vision-exp` becomes the default main model.
- Non-conversation models (GPT, Codex, embedding, speech, image/video generation, moderation, decision models) are kept out of every list; `allowGptModels` brings `gpt-*` back.
- Every model list is sorted by maker, newest first, with the current model on top.

Earlier versions are described in `CHANGELOG.md`.
