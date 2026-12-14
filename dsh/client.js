// Browser half of the modlens dsh plugin: paste-to-path.
//
// A capture-phase paste listener runs before the composer's own handler.
// When the clipboard carries image files, the default intake (attachment ->
// host image admission -> "model does not support images" for text-only
// models) is suppressed; the bytes go to the plugin's host route
// (POST /modlens/paste), land as a private temp file, and the returned path
// is inserted into the composer as plain text. A text-only model then sees
// exactly what Pi, OpenCode, and Claude Code hand their models: a file path,
// which is also the modlens skill's and the read tool's primary trigger.
//
// Hand-written in the lazy-CJS bundle protocol (window.__ModuleLoader__.load
// with a factory returning cordis-plugin exports), so no build step and no
// imports from dsh client packages — the same zero-dependency stance as the
// host half.
window.__ModuleLoader__.load({
  id: '@tokens/dsh-model-manager',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    var ERROR_MESSAGES = {
      en: {
        timeout: 'Request timed out. Please retry.',
        request: 'Request failed. Please retry.',
        cancelled: 'Request cancelled.',
        directory: 'The session model catalog is not ready. Please retry shortly.',
        refresh: 'Unable to refresh the model catalog. Please retry shortly.',
        missingModel: 'The model catalog does not yet contain {provider}/{model}. Please retry shortly.',
        save: 'Unable to save the model selection.',
        invalidSelection: 'Saving the model selection returned an invalid state.',
        invalid_key: 'The API key was rejected. Check the key and retry.',
        unauthenticated: 'A verified API key is required. Check the key in model settings.',
        unreachable: 'Unable to connect to the model service. Check your connection and retry.',
        protocol_temporary: 'Protocol verification is temporarily unavailable. Please retry.',
        unsupported_protocol:
          'This model does not support the selected request protocol. Choose another protocol or model.',
        unsupported_model: 'This model has no supported request protocol. Choose another model.',
        unknown_capability: 'Image support is unknown. Choose how images are handled in model settings.',
        upstream: 'The model service returned an unavailable or invalid response. Please retry.',
        invalid_model: 'The selected model is unavailable on this route. Refresh the catalog and choose another model.',
        invalid_provider: 'The selected provider is unavailable on the current route.',
        invalid_input: 'Invalid settings. Check the entered values and retry.',
      },
      zh: {
        timeout: '请求超时，请重试',
        request: '请求失败，请重试',
        cancelled: '请求已取消',
        directory: '会话模型目录尚未就绪，请稍后重试',
        refresh: '模型目录刷新失败，请稍后重试',
        missingModel: '模型目录尚未刷新到 {provider}/{model}，请稍后重试',
        save: '模型选择保存失败',
        invalidSelection: '模型选择保存返回无效状态',
        invalid_key: 'API Key 被拒绝，请检查后重试。',
        unauthenticated: '需要已验证的 API Key，请在模型设置中检查 Key。',
        unreachable: '无法连接模型服务，请检查网络后重试。',
        protocol_temporary: '协议验证暂时不可用，请重试。',
        unsupported_protocol: '模型不支持所选请求协议，请选择其他协议或模型。',
        unsupported_model: '模型没有受支持的请求协议，请选择其他模型。',
        unknown_capability: '图片能力尚未确认，请在模型设置中选择图片处理方式。',
        upstream: '模型服务不可用或返回了无效响应，请重试。',
        invalid_model: '所选模型在当前线路不可用，请刷新目录后选择其他模型。',
        invalid_provider: '所选提供商在当前线路不可用。',
        invalid_input: '设置无效，请检查输入后重试。',
      },
    }

    function managerError(key, params = {}) {
      var language = typeof document === 'undefined' ? '' : document.documentElement?.lang
      if (!language && typeof navigator !== 'undefined') language = navigator.language
      var labels = ERROR_MESSAGES[/^zh(?:-|$)/i.test(language || '') ? 'zh' : 'en']
      var message = labels[key] || labels.request
      for (var name of Object.keys(params)) message = message.replace(`{${name}}`, () => String(params[name]))
      var error = new Error(message)
      error.code = key
      error.localized = true
      return error
    }

    function responseError(body, fallback = 'request') {
      var known = typeof body?.code === 'string' && Object.hasOwn(ERROR_MESSAGES.en, body.code)
      var error = managerError(known ? body.code : fallback)
      // Preserve unclassified diagnostics separately from the localized UI
      // message. Never infer an error category from a provider's prose.
      if (typeof body?.code === 'string') error.code = body.code
      if (typeof body?.error === 'string') error.diagnostic = body.error
      return error
    }

    function imageFilesOf(event) {
      var items = event.clipboardData?.items
      if (!items) return []
      var files = []
      for (var i = 0; i < items.length; i++) {
        var item = items[i]
        if (item.kind !== 'file') continue
        var file = item.getAsFile()
        if (file && /^image\//.test(file.type)) files.push(file)
      }
      return files
    }

    function insertText(target, text) {
      var el = target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') ? target : document.activeElement
      if (!el || (el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT')) return
      el.focus()
      // execCommand fires the input event React's controlled textarea needs;
      // the prototype-setter dance is the fallback for engines dropping it.
      var inserted = false
      try {
        inserted = document.execCommand('insertText', false, text)
      } catch {
        inserted = false
      }
      if (!inserted) {
        var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
        var setter = Object.getOwnPropertyDescriptor(proto, 'value').set
        setter.call(el, el.value + text)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }

    function uploadOne(file) {
      return file.arrayBuffer().then((buffer) =>
        fetch('/modlens/paste', { method: 'POST', body: buffer }).then((res) => {
          if (!res.ok) {
            return res
              .json()
              .catch(() => ({}))
              .then((body) => {
                var error = new Error(body.error || `paste upload failed (${res.status})`)
                error.status = res.status
                throw error
              })
          }
          return res.json()
        }),
      )
    }

    function currentModelLabel() {
      var buttons = document.querySelectorAll('button[aria-label]')
      for (var i = 0; i < buttons.length; i++) {
        var label = buttons[i].getAttribute('aria-label') || ''
        if (/选择模型|select model|current model/i.test(label)) return label
      }
      return ''
    }

    // Whether to take a paste over is the HOST's call (GET /modlens/paste
    // with the selector label; the host resolves it against real model
    // metadata). A name regex here once declared every vision model it did
    // not recognize text-only and hijacked its native paste. The verdict is
    // cached per label and refreshed in the background; until a label has a
    // cached `true`, pastes stay native — the safe direction for both a
    // vision model (keeps its thumbnail) and a text-only one (keeps only its
    // old error message, once). `enabled: false` (pasteToPath: false) or a
    // 404 (no host half) means the route is off, so the client stands down
    // entirely instead of swallowing pastes into a dead endpoint.
    var routeAvailable = true
    var verdicts = {}
    // A verdict older than this is UNKNOWN again, even while a refresh is in
    // flight: the route's model metadata can change mid-session (discovery
    // sweeps, provider mounts), and acting on a long-stale `true` is exactly
    // the vision-model hijack this design exists to prevent. The bound is a
    // backstop, since every focus and paste re-asks anyway.
    var VERDICT_MAX_AGE_MS = 60000

    function refreshVerdict(label) {
      if (!routeAvailable) return
      var cached = verdicts[label]
      // Dedupe only on an in-flight request, never on freshness: the host's
      // model inventory can change under an unchanged label (a same-named
      // route mounting mid-session), so every focus and paste re-asks and a
      // stale answer survives at most one local round-trip.
      if (cached?.pending) return
      var entry = { pending: true, takeover: cached ? cached.takeover : false, at: cached ? cached.at : 0 }
      verdicts[label] = entry
      fetch(`/modlens/paste?model=${encodeURIComponent(label)}`)
        .then((res) => {
          if (res.status === 404) {
            routeAvailable = false
            entry.pending = false
            return null
          }
          if (!res.ok) throw new Error(`policy ${res.status}`)
          return res.json()
        })
        .then((body) => {
          entry.pending = false
          // The host answers "off" explicitly where paste-to-path is disabled.
          if (body && body.enabled === false) {
            routeAvailable = false
            return
          }
          if (body) {
            entry.takeover = body.takeover === true
            entry.at = Date.now()
          }
        })
        .catch(() => {
          entry.pending = false
        })
    }

    // A paste needs the composer focused first, so a focus-time prefetch has
    // the verdict ready before the first paste can land.
    function onFocusIn() {
      refreshVerdict(currentModelLabel())
    }

    /**
     * Skip the upstream selector's otherwise-empty root pane.
     *
     * DSH normally opens a Model / Reasoning pair before the actual model
     * list. TokensAPI models currently expose no selectable reasoning levels,
     * so that root contains only one "Model" row and costs an unnecessary
     * second click. Auto-drill only in that exact one-row case. If a future
     * model exposes reasoning levels, the two-row upstream menu remains
     * untouched so users can still choose them.
     */
    function singleModelMenuItem(trigger) {
      if (trigger?.getAttribute('aria-expanded') !== 'true') return null
      var menuId = trigger.getAttribute('aria-controls')
      var menu = menuId && typeof document.getElementById === 'function' ? document.getElementById(menuId) : null
      if (!menu || typeof menu.querySelectorAll !== 'function') return null
      if (menu.querySelectorAll('[role="menuitemradio"]').length > 0) return null
      var rootItems = menu.querySelectorAll('button[role="menuitem"]')
      return rootItems.length === 1 ? rootItems[0] : null
    }

    var modelMenuDrillEpoch = 0

    function onModelSelectClick(event) {
      var target = event?.target
      var trigger =
        target && typeof target.closest === 'function' ? target.closest('button[aria-haspopup="menu"]') : null
      if (!trigger) return
      var label = trigger.getAttribute('aria-label') || ''
      if (!/选择模型|select model|current model/i.test(label)) return

      var epoch = modelMenuDrillEpoch
      var attempts = 0
      var drill = () => {
        if (epoch !== modelMenuDrillEpoch) return
        var item = singleModelMenuItem(trigger)
        if (item && typeof item.click === 'function') {
          item.click()
          return
        }
        attempts += 1
        if (attempts < 4 && trigger.getAttribute('aria-expanded') !== 'false') {
          window.requestAnimationFrame(drill)
        }
      }
      window.requestAnimationFrame(drill)
    }

    var MODEL_MENU_STYLE_ID = 'tokens-model-manager-menu-style'
    var MODEL_MENU_STYLE = `
[role="menu"][aria-label="模型与推理等级"] [role="group"] > [id]:first-child,
[role="menu"][aria-label="Model and reasoning effort"] [role="group"] > [id]:first-child {
  background: color-mix(in srgb, Canvas 94%, var(--theme-accent-primary, currentColor) 6%) !important;
  box-shadow: 0 1px 0 var(--theme-border-subtle, var(--dsw-alias-border-l1, transparent));
}`

    /**
     * Keep the sticky provider heading opaque inside the tenant's glass menu.
     * The product theme intentionally makes floating menus translucent, but a
     * sticky heading must cover the rows scrolling underneath it or the group
     * name appears offset and mixed with model text.
     */
    function installModelMenuStyle() {
      var root = document.head || document.documentElement
      if (!root || typeof document.createElement !== 'function' || typeof root.appendChild !== 'function') {
        return () => {}
      }
      var previous = document.getElementById?.(MODEL_MENU_STYLE_ID)
      if (previous && typeof previous.remove === 'function') previous.remove()
      var style = document.createElement('style')
      style.id = MODEL_MENU_STYLE_ID
      style.textContent = MODEL_MENU_STYLE
      root.appendChild(style)
      return () => style.remove()
    }

    function onPaste(event) {
      if (!routeAvailable) return
      var files = imageFilesOf(event)
      if (files.length === 0) return
      var label = currentModelLabel()
      var cached = verdicts[label]
      refreshVerdict(label)
      // No fresh confirmed host verdict: leave the paste native. Wrong only
      // for a text-only model's very first paste, and self-correcting.
      if (!cached || cached.at === 0 || cached.takeover !== true || Date.now() - cached.at > VERDICT_MAX_AGE_MS) return
      // Take the paste before the composer's intake starts an attachment (and
      // with it the host-side image admission a text-only model fails).
      event.preventDefault()
      event.stopImmediatePropagation()
      var target = event.target
      Promise.all(files.map(uploadOne))
        .then((results) => {
          var text = results
            .map((r) => r.path)
            .filter(Boolean)
            .join(' ')
          if (text) insertText(target, `${text} `)
        })
        .catch((error) => {
          // A 404 here means the route vanished AFTER a verdict confirmed it
          // (plugin disposed mid-session): that race can cost this one paste
          // — preventDefault already ran — but never another. Stand down and
          // forget every verdict, so the next paste goes native immediately.
          if (error && error.status === 404) {
            routeAvailable = false
            verdicts = {}
          }
          console.error(`[modlens] paste-to-path failed: ${error?.message ? error.message : error}`)
        })
    }

    // The settings card (issue #39). dsh renders a fixed set of plugin cards
    // and does not enumerate settings namespaces, so a card is contributed
    // through the `settings.plugin.item` slot rather than by declaring a
    // schema. It reads and writes the host route above, which owns
    // ~/.modlens/config.json: the browser never sees an API key, and never
    // sends a blank one back over a stored key.
    var ENGINES = ['antigravity-cli', 'gemini-api', 'openai', 'anthropic', 'claude-cli']
    var REUSE = ['claude', 'codex', 'opencode', 'pi', 'grok']

    // Two short label sets rather than a locale bundle: the card has a dozen
    // strings, and a bundle would be more machinery than the thing it labels.
    var TEXT = {
      en: {
        title: 'Vision engine (ModLens)',
        subtitle: 'Vision engine provider configuration.',
        openConfig: 'Open config file',
        automatic: 'Automatic (failover chain decides)',
        pickToConfigure: 'Pick an engine above to configure its key and endpoint.',
        engine: 'Engine',
        apiKey: 'API key',
        baseUrl: 'Base URL',
        model: 'Model',
        stored: 'stored, leave empty to keep it',
        unset: 'not set',
        fallback: 'provider default',
        save: 'Save',
        saving: 'saving...',
        saved: 'saved',
        loading: 'loading...',
        discard: 'Discard',
        cliNote: 'This engine signs in through its own CLI: no key, no endpoint.',
        autoTitle: 'Auto mode',
        autoHint: 'Reuse the vision engines already on this machine.',
        found: 'found',
        notLoggedIn: 'found, not signed in',
        notFound: 'not on this machine',
        envSourced:
          'These come from environment variables. Saving copies them into the config file, which then becomes this engine’s only source.',
      },
      zh: {
        title: '视觉引擎（ModLens）',
        subtitle: '视觉引擎提供商配置。',
        openConfig: '打开配置文件',
        automatic: '自动（不固定，由故障转移链决定）',
        pickToConfigure: '在上面选一个引擎，才能配置它的密钥和地址。',
        engine: '引擎',
        apiKey: 'API 密钥',
        baseUrl: '接口地址',
        model: '模型',
        stored: '已保存，留空即不改动',
        unset: '未设置',
        fallback: '使用该引擎默认值',
        save: '保存',
        saving: '保存中…',
        saved: '已保存',
        loading: '加载中…',
        discard: '放弃修改',
        cliNote: '该引擎通过自己的 CLI 登录，无需密钥和接口地址。',
        autoTitle: 'auto 模式',
        autoHint: '自动复用本机已有视觉引擎。',
        found: '已找到',
        notLoggedIn: '已找到，未登录',
        notFound: '本机没有',
        envSourced: '这些值来自环境变量。保存会把它们写进配置文件，此后该引擎只认配置文件。',
      },
    }

    function labels() {
      var lang = (document.documentElement.lang || navigator.language || 'en').toLowerCase()
      return lang.indexOf('zh') === 0 ? TEXT.zh : TEXT.en
    }

    // The next draft when the engine changes or a summary arrives. The three
    // engine fields belong to the newly selected engine; the reuse grants are
    // the user's pending answers and survive an engine switch, since granting
    // codex has nothing to do with which engine reads the images.
    function nextDraft(summary, provider, keepReuse) {
      // provider '' is its own answer: not pinned, the failover chain
      // decides. There is then no single engine whose key belongs in these
      // fields, so they stay empty and the card says how to get them back.
      var engine = summary.engines[provider] || { baseUrl: '', model: '' }
      return {
        provider: provider,
        apiKey: '',
        baseUrl: engine.baseUrl,
        model: engine.model,
        reuse: Object.assign({}, keepReuse || summary.reuse),
      }
    }

    // What one save is actually about. The pin travels only when the select
    // moved; the engine fields only when they were edited. A save that always
    // carried both pinned an engine nobody chose and wrote the values the
    // card loaded back over whatever the file holds now.
    function savePayload(summary, draft) {
      var payload = { reuse: {} }
      REUSE.forEach((name) => {
        if (draft.reuse[name] !== summary.reuse[name]) {
          payload.reuse[name] = draft.reuse[name]
        }
      })
      if (draft.provider !== summary.provider) {
        payload.provider = draft.provider
      }
      var pristine = nextDraft(summary, draft.provider, draft.reuse)
      var engineEdited = draft.apiKey !== '' || draft.baseUrl !== pristine.baseUrl || draft.model !== pristine.model
      if (draft.provider !== '' && engineEdited) {
        payload.engine = draft.provider
        payload.apiKey = draft.apiKey
        payload.baseUrl = draft.baseUrl
        payload.model = draft.model
      }
      return payload
    }

    /**
     * How to render the API key field so the characters are hidden.
     *
     * A real password input makes Safari's iCloud Keychain offer to enable
     * autofill for the site and then pop its bubble on every focus, for a
     * field that is always empty: the key lives in the config file and the
     * host never sends it here, only whether one is stored. `autocomplete`
     * cannot turn that off, because WebKit ignores it on password fields on
     * purpose (issue #56). Masking with text-security gets the same hidden
     * characters without ever being a password field, and it also keeps a key
     * meant for one machine out of a synced keychain.
     *
     * Feature-detected rather than assumed. Where the property is missing the
     * field stays a password input: the nuisance is worth more than the
     * alternative, which is somebody's API key rendered in clear text while
     * they type it.
     *
     * This is a trade, not a free win, and the cost falls on people who are
     * not in the room. A password input carries a protected state into the
     * accessibility tree, and screen readers stop reading characters back
     * because of it. Masking is only paint: VoiceOver and NVDA will read this
     * key aloud, and ARIA has no equivalent to restore. Selection and copy
     * also become possible, and an IME candidate window shows what is being
     * typed above the field. Accepted here because the field is empty in
     * normal use (the key lives in the config file and is never sent to the
     * browser), so what a screen reader can read back is what the user is
     * typing at that moment, not a stored secret.
     */
    /**
     * Whether this browser masks a text field's characters. Only the prefixed
     * property exists: there is no unprefixed `text-security`, so probing for
     * one would be dead code that reads like a real path.
     *
     * A throwing `supports` counts as no support. The spec says the two
     * argument form returns false for an unknown property rather than
     * throwing, but this runs inside render, where an exception takes the
     * whole settings surface down instead of costing one field.
     */
    function supportsTextSecurity() {
      try {
        return (
          typeof CSS === 'object' &&
          CSS !== null &&
          typeof CSS.supports === 'function' &&
          CSS.supports('-webkit-text-security', 'disc') === true
        )
      } catch {
        return false
      }
    }

    function secretFieldProps() {
      if (!supportsTextSecurity()) {
        return { type: 'password' }
      }
      return {
        type: 'text',
        autoComplete: 'off',
        autoCorrect: 'off',
        autoCapitalize: 'off',
        spellCheck: false,
        style: { WebkitTextSecurity: 'disc' },
      }
    }

    function ConfigCard(react, ui) {
      var h = react.createElement
      var Input = ui.Input

      // The chrome is the native plugin card's, value for value (border,
      // layer backgrounds, 12px radius, header row with a rotating chevron,
      // footer with discard ghost + save primary), so this card reads as a
      // sibling of the built-in three rather than a lodger.
      var chevron = (open) =>
        h(
          'svg',
          {
            width: 16,
            height: 16,
            viewBox: '0 0 16 16',
            style: {
              color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))',
              flex: 'none',
              transition: 'transform .16s',
              transform: open ? 'rotate(180deg)' : 'none',
            },
          },
          h('path', {
            d: 'M4 6l4 4 4-4',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.5,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
        )

      return function ModlensCard() {
        var t = labels()
        var openState = react.useState(false)
        var summaryState = react.useState(null)
        var draftState = react.useState(null)
        var noteState = react.useState('')
        var open = openState[0]
        var summary = summaryState[0]
        var draft = draftState[0]
        var note = noteState[0]

        var seed = (next, provider, keepReuse) => nextDraft(next, provider, keepReuse)

        var load = react.useCallback(() => {
          // discover: the self-check probing which local harnesses exist to
          // be borrowed. Paid once per expand, cached host-side.
          fetch('/modlens/config?discover=1')
            .then((r) =>
              r.json().then((body) => {
                if (!r.ok) throw responseError(body)
                return body
              }),
            )
            .then((next) => {
              summaryState[1](next)
              draftState[1](seed(next, next.provider))
              noteState[1]('')
            })
            .catch((error) => {
              noteState[1](String(error.message ? error.message : error))
            })
        }, [])

        react.useEffect(() => {
          if (open && summary === null) load()
        }, [open, summary, load])

        // A row wrapping ONE control is a label, which names that control. A
        // row wrapping a set of them must not be: the label becomes the first
        // checkbox's accessible name and swallows the whole section's prose.
        // Those rows are a named group instead.
        var fieldRow = (label, control, key, groupName) =>
          h(
            groupName ? 'div' : 'label',
            {
              key: key,
              role: groupName ? 'group' : undefined,
              'aria-label': groupName || undefined,
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                padding: '12px 0',
                borderTop: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
              },
            },
            h('div', { style: { fontSize: '13px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, label),
            control,
          )

        var body = null
        if (open) {
          if (summary === null || draft === null) {
            body = h(
              'div',
              {
                style: {
                  padding: '12px 0',
                  color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))',
                  fontSize: '13px',
                },
              },
              note || t.loading,
            )
          } else {
            var keyless = (summary.keyless || []).indexOf(draft.provider) >= 0
            var current = summary.engines[draft.provider] || { hasKey: false }
            var pristine = seed(summary, draft.provider)
            var dirty =
              draft.provider !== summary.provider ||
              draft.apiKey !== '' ||
              draft.baseUrl !== pristine.baseUrl ||
              draft.model !== pristine.model ||
              REUSE.some((name) => draft.reuse[name] !== summary.reuse[name])

            var set = (key, value) => {
              var next = Object.assign({}, draft)
              next[key] = value
              draftState[1](next)
              noteState[1]('')
            }

            var inputProps = (key, placeholder) => ({
              value: draft[key],
              placeholder: placeholder,
              onChange: (event) => {
                set(key, event.target.value)
              },
            })
            var textField = (label, key, type, placeholder) =>
              fieldRow(label, h(Input, Object.assign(inputProps(key, placeholder), { type: type })), key)
            // Its own function rather than a `type` string the caller has to
            // spell right. A sentinel compared with `===` fails open: one
            // typo, or a later edit passing 'text', and the key renders in
            // clear text with every test still green.
            var secretField = (label, key, placeholder) =>
              fieldRow(label, h(Input, Object.assign(inputProps(key, placeholder), secretFieldProps())), key)

            // Auto mode: the probes say which harnesses exist on this
            // machine. Found ones get a checkbox with their status; missing
            // ones are named as absent so the list explains itself.
            var probes = Array.isArray(summary.discovery) ? summary.discovery : null
            // Being listed means being found: an absent harness is simply
            // not shown, and only "not signed in" earns a note.
            var autoRows = REUSE.filter((name) => {
              if (!probes) return true
              var probe = probes.find((candidate) => candidate.harness === name)
              return probe ? probe.cliFound : false
            }).map((name) => {
              var probe = probes?.find((candidate) => candidate.harness === name)
              return h(
                'label',
                {
                  key: name,
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    fontSize: '13px',
                  },
                },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(draft.reuse[name]),
                  onChange: (event) => {
                    var next = Object.assign({}, draft.reuse)
                    next[name] = event.target.checked
                    set('reuse', next)
                  },
                }),
                h('span', null, name),
                probe && probe.loggedIn === false
                  ? h(
                      'span',
                      {
                        style: {
                          color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))',
                          fontSize: '12px',
                        },
                      },
                      t.notLoggedIn,
                    )
                  : null,
              )
            })

            body = h(
              'div',
              null,
              fieldRow(
                t.engine,
                h(
                  'select',
                  {
                    value: draft.provider,
                    onChange: (event) => {
                      draftState[1](seed(summary, event.target.value, draft.reuse))
                      noteState[1]('')
                    },
                    style: {
                      appearance: 'none',
                      width: '100%',
                      padding: '8px 12px',
                      borderRadius: '8px',
                      border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                      background: 'transparent',
                      color: 'inherit',
                      font: 'inherit',
                      fontSize: '13px',
                    },
                  },
                  [h('option', { key: '', value: '' }, t.automatic)].concat(
                    ENGINES.map((name) => h('option', { key: name, value: name }, name)),
                  ),
                ),
                'engine',
              ),
              draft.provider === ''
                ? fieldRow(
                    t.apiKey,
                    h(
                      'div',
                      {
                        style: {
                          fontSize: '13px',
                          color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))',
                        },
                      },
                      t.pickToConfigure,
                    ),
                    'unpinned',
                  )
                : keyless
                  ? fieldRow(
                      t.apiKey,
                      h(
                        'div',
                        {
                          style: { fontSize: '13px', color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))' },
                        },
                        t.cliNote,
                      ),
                      'clinote',
                    )
                  : secretField(t.apiKey, 'apiKey', current.hasKey ? t.stored : t.unset),
              draft.provider === '' || keyless ? null : textField(t.baseUrl, 'baseUrl', 'text', t.fallback),
              draft.provider === '' ? null : textField(t.model, 'model', 'text', t.fallback),
              // Where these values are coming from, said once, because the
              // first save moves them: an engine the file names takes its
              // settings from the file alone.
              draft.provider === '' || current.source !== 'env'
                ? null
                : fieldRow(
                    '',
                    h(
                      'div',
                      {
                        style: {
                          fontSize: '13px',
                          color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))',
                        },
                      },
                      t.envSourced,
                    ),
                    'envsourced',
                  ),
              fieldRow(
                h(
                  'span',
                  null,
                  t.autoTitle,
                  h(
                    'span',
                    {
                      style: {
                        color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))',
                        fontWeight: 400,
                        marginLeft: '8px',
                      },
                    },
                    t.autoHint,
                  ),
                ),
                h(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', gap: '10px 18px', paddingTop: '2px' } },
                  autoRows,
                ),
                'auto',
                t.autoTitle,
              ),
              h(
                'div',
                {
                  key: 'footer',
                  style: {
                    borderTop: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                    display: 'flex',
                    justifyContent: 'flex-end',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '12px 0 4px',
                  },
                },
                h(
                  'a',
                  {
                    href: '#',
                    onClick: (event) => {
                      event.preventDefault()
                      fetch('/modlens/config', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ open: true }),
                      }).catch(() => {})
                    },
                    style: {
                      fontSize: '12px',
                      color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))',
                      textDecoration: 'underline',
                      textUnderlineOffset: '2px',
                    },
                  },
                  t.openConfig,
                ),
                h(
                  'span',
                  {
                    role: 'status',
                    style: {
                      marginRight: 'auto',
                      marginLeft: '10px',
                      fontSize: '12px',
                      color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))',
                    },
                  },
                  note,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: !dirty || note === t.saving,
                    onClick: () => {
                      draftState[1](seed(summary, summary.provider))
                      noteState[1]('')
                    },
                    style: {
                      appearance: 'none',
                      font: 'inherit',
                      fontSize: '13px',
                      lineHeight: 1.5,
                      cursor: dirty ? 'pointer' : 'default',
                      border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                      borderRadius: '8px',
                      padding: '5px 14px',
                      background: 'none',
                      color: 'var(--dsw-alias-label-secondary, inherit)',
                      opacity: dirty ? 1 : 0.4,
                    },
                  },
                  t.discard,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: !dirty || note === t.saving,
                    onClick: () => {
                      noteState[1](t.saving)
                      var payload = savePayload(summary, draft)
                      fetch('/modlens/config', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(payload),
                      })
                        .then((r) =>
                          r.json().then((payload) => {
                            if (!r.ok) throw new Error(payload.error || 'save failed')
                            return payload
                          }),
                        )
                        .then((next) => {
                          // The save response carries no discovery; keep the
                          // probes already on screen.
                          next.discovery = summary.discovery
                          summaryState[1](next)
                          draftState[1](seed(next, next.provider))
                          noteState[1](t.saved)
                        })
                        .catch((error) => {
                          noteState[1](String(error.message ? error.message : error))
                        })
                    },
                    style: {
                      appearance: 'none',
                      font: 'inherit',
                      fontSize: '13px',
                      lineHeight: 1.5,
                      cursor: dirty ? 'pointer' : 'default',
                      border: '1px solid transparent',
                      borderRadius: '8px',
                      padding: '5px 14px',
                      background: 'var(--dsw-alias-state-business-primary, currentColor)',
                      color: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.05))',
                      opacity: dirty ? 1 : 0.4,
                    },
                  },
                  t.save,
                ),
              ),
            )
          }
        }

        return h(
          'div',
          {
            style: {
              border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
              background: open
                ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))'
                : 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.05))',
              borderRadius: '12px',
              transition: 'border-color .16s, background .16s',
            },
          },
          h(
            'button',
            {
              type: 'button',
              'aria-expanded': open,
              onClick: () => {
                openState[1](!open)
              },
              style: {
                appearance: 'none',
                width: '100%',
                font: 'inherit',
                color: 'inherit',
                textAlign: 'left',
                cursor: 'pointer',
                background: 'none',
                border: 0,
                borderRadius: '12px',
                display: 'flex',
                alignItems: 'center',
                gap: '12px',
                padding: '14px 16px',
              },
            },
            h(
              'div',
              { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: '14px', fontWeight: 600 } }, t.title),
              h(
                'div',
                {
                  style: {
                    color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))',
                    fontSize: '13px',
                    lineHeight: 1.5,
                  },
                },
                t.subtitle,
              ),
            ),
            chevron(open),
          ),
          open ? h('div', { style: { margin: '0 16px', paddingBottom: '8px' } }, body) : null,
        )
      }
    }

    var MANAGER_TEXT = {
      en: {
        nav: 'Models',
        title: 'TokensAPI models',
        intro: 'Manage the TokensAPI endpoint, model route, and API key in one place.',
        key: 'API key',
        missing: 'Not configured',
        ready: 'Configured',
        save: 'Save API key',
        saveModels: 'Save endpoint and models',
        saving: 'Saving...',
        modelsSaved: 'Endpoint and model choices saved',
        sessionSwitchFailed: 'Settings were saved, but the current session could not switch: ',
        modelsUnavailable: 'The model list is temporarily unavailable.',
        stored: 'Saved API key',
        maskedKey: '••••••••••••••••',
        keyHint: 'Use Show or Copy, or type a new key to replace the saved value.',
        copy: 'Copy',
        copied: 'API key copied',
        copyFailed: 'Unable to copy the API key',
        searchModels: 'Search models',
        noModels: 'No matching models',
        main: 'Main model',
        protocol: 'Request protocol',
        protocolHint: 'Applies to new requests. Start a new conversation when changing protocol for an active task.',
        vision: 'Vision model',
        imageHandling: 'Image handling',
        nativeImageChoice: 'Use main model natively',
        bridgeImageChoice: 'Use vision model',
        nativeVision: 'Conversations and images are both handled natively by {mainModel}.',
        bridgeVision:
          'Conversations are handled by {mainModel}. Images are read by {visionModel} and passed to the main model.',
        directVision:
          'Conversations are handled by {mainModel}. Images are unavailable because native image support is not confirmed and the vision bridge is disabled.',
        unknownVision: '{mainModel} does not publish image capability. Choose how images are handled before saving.',
        endpoint: 'Endpoint',
        gateTitle: 'Enter your TokensAPI API key',
        gateIntro: 'The key is verified before Desktop opens. Chat and vision stay locked until verification succeeds.',
        gateReverify: 'A key is stored but was not verified by this version. Enter it again to continue.',
        checking: 'Checking sign-in status...',
        verify: 'Verify and continue',
        verifying: 'Verifying...',
        show: 'Show',
        hide: 'Hide',
        officialEntry: 'Fallback route',
        tokensEntry: 'TokensAPI settings',
        currentRoute: 'Current route',
        tokensRoute: 'TokensAPI',
        fallbackRoute: 'Fallback route',
        routeActive: 'Currently active',
        officialTitle: 'Fallback model route',
        officialIntro:
          'This route has its own endpoint, model, and API key. It never changes the TokensAPI sign-in key; images continue through the existing TokensAPI vision bridge.',
        officialKey: 'Fallback API Key',
        officialFetchModels: 'Get models',
        officialFetchingModels: 'Getting models...',
        officialModelsLoaded:
          '{count} models loaded from the current endpoint. The first model is selected by default.',
        officialModelsHint: 'Enter the endpoint and fallback API key, then get the model list from /models.',
        officialSave: 'Save fallback settings',
        officialSwitch: 'Switch to fallback',
        officialActive: 'Fallback route active',
        backTokens: 'Back to TokensAPI',
        fixedValue: 'Fixed',
        officialVision: 'Chat uses {mainModel}. Images continue through the TokensAPI vision model {visionModel}.',
        offlineMain: 'Model {from} is no longer available; switched to {to}.',
        offlineVision: 'Vision model {from} is no longer available; switched to {to}.',
        offlineFallback: 'Fallback route model {from} is no longer available; switched to {to}.',
        filteredMain: 'Model {from} is not available in TokensCowork; switched to {to}.',
        filteredVision: 'Vision model {from} is not available in TokensCowork; switched to {to}.',
        filteredFallback: 'Fallback route model {from} is not available in TokensCowork; switched to {to}.',
        offlineDismiss: 'Got it',
        sectionLoading: 'Loading model settings...',
        sectionRetry: 'Retry',
      },
      zh: {
        nav: '模型',
        title: 'TokensAPI 模型',
        intro: '在这里统一管理 TokensAPI 接口、模型路线和 API Key。',
        key: 'API Key',
        missing: '未配置',
        ready: '已配置',
        save: '保存 API Key',
        saveModels: '保存接口和模型',
        saving: '保存中…',
        modelsSaved: '接口和模型选择已保存',
        sessionSwitchFailed: '配置已保存，但当前会话切换失败：',
        modelsUnavailable: '暂时无法获取模型列表。',
        stored: 'API Key 已保存',
        maskedKey: '••••••••••••••••',
        keyHint: '可点击“显示”或“复制”，也可以直接输入新 Key 进行替换。',
        copy: '复制',
        copied: 'API Key 已复制',
        copyFailed: '无法复制 API Key',
        searchModels: '搜索模型',
        noModels: '没有匹配的模型',
        main: '主模型',
        protocol: '请求协议',
        protocolHint: '从下一次请求开始生效；进行中的任务切换协议后，建议新建会话。',
        vision: '视觉模型',
        imageHandling: '图片处理方式',
        nativeImageChoice: '主模型原生处理',
        bridgeImageChoice: '使用视觉模型处理',
        nativeVision: '对话和图片均由 {mainModel} 原生处理。',
        bridgeVision: '对话由 {mainModel} 处理，图片由 {visionModel} 读取后交给主模型。',
        directVision: '对话由 {mainModel} 处理；由于未确认原生图片能力且视觉桥接已关闭，当前不能处理图片。',
        unknownVision: '{mainModel} 没有声明图片能力，请先选择图片处理方式再保存。',
        endpoint: '接口地址',
        gateTitle: '请输入 TokensAPI API Key',
        gateIntro: 'Desktop 会先验证 Key；验证成功前，聊天和识图功能保持锁定。',
        gateReverify: '检测到旧版本保存的 Key，但尚未经过本版本验证。请重新输入后继续。',
        checking: '正在检查登录状态…',
        verify: '验证并进入',
        verifying: '正在验证…',
        show: '显示',
        hide: '隐藏',
        officialEntry: '备用线路',
        tokensEntry: 'TokensAPI 配置',
        currentRoute: '当前线路',
        tokensRoute: 'TokensAPI',
        fallbackRoute: '备用线路',
        routeActive: '当前正在使用',
        officialTitle: '备用模型线路',
        officialIntro:
          '这里使用独立的请求地址、模型和 API Key，不会修改 TokensAPI 登录 Key；图片继续使用现有 TokensAPI 视觉桥接。',
        officialKey: '备用线路 API Key',
        officialFetchModels: '获取模型',
        officialFetchingModels: '正在获取模型…',
        officialModelsLoaded: '已从当前接口获取 {count} 个模型，并默认选中第一个模型。',
        officialModelsHint: '填写接口地址和备用线路 API Key，然后从 /models 获取真实模型列表。',
        officialSave: '保存备用线路配置',
        officialSwitch: '切换备用线路',
        officialActive: '当前正在使用备用线路',
        backTokens: '切回 TokensAPI',
        fixedValue: '固定配置',
        officialVision: '对话由 {mainModel} 处理，图片继续由 TokensAPI 视觉模型 {visionModel} 读取。',
        offlineMain: '模型 {from} 已下线，已切换为 {to}',
        offlineVision: '视觉模型 {from} 已下线，已切换为 {to}',
        offlineFallback: '备用线路模型 {from} 已下线，已切换为 {to}',
        filteredMain: '模型 {from} 在 TokensCowork 中不可用，已切换为 {to}',
        filteredVision: '视觉模型 {from} 在 TokensCowork 中不可用，已切换为 {to}',
        filteredFallback: '备用线路模型 {from} 在 TokensCowork 中不可用，已切换为 {to}',
        offlineDismiss: '知道了',
        sectionLoading: '正在加载模型设置…',
        sectionRetry: '重试',
      },
    }

    function managerLabels() {
      var lang = (document.documentElement?.lang || globalThis.navigator?.language || 'en').toLowerCase()
      return lang.indexOf('zh') === 0 ? MANAGER_TEXT.zh : MANAGER_TEXT.en
    }

    var OFFLINE_NOTICE_KEYS = { main: 'offlineMain', vision: 'offlineVision', fallback: 'offlineFallback' }
    // A model TokensCowork's own rules keep out (gpt-*, embeddings, ...) is not
    // "offline": TokensAPI still lists it, so the notice says so differently.
    var FILTERED_NOTICE_KEYS = { main: 'filteredMain', vision: 'filteredVision', fallback: 'filteredFallback' }

    /**
     * The host's record of models it replaced because the catalogue dropped
     * them, or null when the status carries none (or a malformed one).
     */
    function modelNoticeOf(body) {
      var notice = body?.modelNotice
      if (!notice || typeof notice.id !== 'string' || !Array.isArray(notice.changes)) return null
      var changes = notice.changes.filter(
        (change) =>
          Object.hasOwn(OFFLINE_NOTICE_KEYS, change?.kind) &&
          typeof change.from === 'string' &&
          typeof change.to === 'string',
      )
      return changes.length > 0 ? { id: notice.id, changes: changes } : null
    }

    /**
     * One localized sentence per replaced model, e.g. 「模型 A 已下线，已切换为 B」, or
     * 「模型 A 在 TokensCowork 中不可用，已切换为 B」 when the plugin's own filter dropped it.
     */
    function modelNoticeLines(t, notice) {
      return (notice?.changes ?? []).map((change) => {
        var keys = change.reason === 'filtered' ? FILTERED_NOTICE_KEYS : OFFLINE_NOTICE_KEYS
        return t[keys[change.kind]].replace('{from}', () => change.from).replace('{to}', () => change.to)
      })
    }

    // The latest notice seen in any status response, for the app-wide toast.
    // The settings page reads its own status; this feed exists so the notice is
    // seen even when that page is never opened.
    var modelNoticeFeed = {
      notice: null,
      listeners: new Set(),
      accept(body) {
        var notice = modelNoticeOf(body)
        if (notice?.id === modelNoticeFeed.notice?.id) return
        if (!notice && !modelNoticeFeed.notice) return
        modelNoticeFeed.notice = notice
        for (var listener of [...modelNoticeFeed.listeners]) listener()
      },
      subscribe(listener) {
        modelNoticeFeed.listeners.add(listener)
        return () => modelNoticeFeed.listeners.delete(listener)
      },
    }

    // A notice is toasted once per page session, reload included; the settings
    // page keeps showing it until the user saves or dismisses it there.
    function toastedNotice(id, mark) {
      var key = 'tokens-model-manager:toasted-notice'
      try {
        var storage = typeof sessionStorage === 'undefined' ? null : sessionStorage
        if (mark) storage?.setItem(key, id)
        return storage?.getItem(key) === id
      } catch {
        return false
      }
    }

    /**
     * App-wide toast for a replaced model, mounted in the Host's `shell.overlay`
     * seat with the Host's own Toast primitive, so it looks like every other
     * Desktop banner and does not depend on which page is open.
     */
    function ModelNoticeToast(react, Toast) {
      var h = react.createElement
      return function TokensModelNoticeToast() {
        var noticePair = react.useState(() => modelNoticeFeed.notice)
        var shownPair = react.useState('')
        react.useEffect(() => modelNoticeFeed.subscribe(() => noticePair[1](modelNoticeFeed.notice)), [])
        var notice = noticePair[0]
        var visible = notice && shownPair[0] !== notice.id && !toastedNotice(notice.id, false)
        if (!visible) return null
        var t = managerLabels()
        return h(Toast, {
          key: notice.id,
          text: modelNoticeLines(t, notice).join(t === MANAGER_TEXT.zh ? '；' : ' '),
          holdMs: 8000,
          onDone: () => {
            toastedNotice(notice.id, true)
            shownPair[1](notice.id)
          },
        })
      }
    }

    /**
     * Keep configuration-page navigation separate from route activation.
     *
     * A user must be able to inspect either route without changing the model
     * used by conversations. Only the explicit action returned here switches
     * the active route.
     */
    function routeControlState(channel, officialPanel) {
      var activeChannel = channel === 'official' ? 'official' : 'tokensapi'
      var pageChannel = officialPanel ? 'official' : 'tokensapi'
      return {
        activeChannel: activeChannel,
        pageChannel: pageChannel,
        pageActive: activeChannel === pageChannel,
        action: activeChannel === pageChannel ? '' : pageChannel === 'official' ? 'switchOfficial' : 'switchTokensAPI',
      }
    }

    /**
     * The vision picker's list: the plugin's model order (main model first),
     * with the saved vision model moved to the top instead.
     * @param state - model-manager status.
     * @returns the models to offer.
     */
    function visionCandidates(state) {
      var models = Array.isArray(state?.models) ? state.models : []
      var index = models.findIndex((model) => model?.id === state?.visionModel)
      if (index <= 0) return models
      return [models[index], ...models.slice(0, index), ...models.slice(index + 1)]
    }

    function selectedModelVisionMode(state, mainModel) {
      var selected = Array.isArray(state?.models) ? state.models.find((model) => model?.id === mainModel) : null
      if (
        selected?.visionMode === 'native' ||
        selected?.visionMode === 'bridge' ||
        selected?.visionMode === 'direct' ||
        selected?.visionMode === 'unknown'
      ) {
        return selected.visionMode
      }
      if (
        mainModel === state?.mainModel &&
        (state?.visionMode === 'native' || state?.visionMode === 'bridge' || state?.visionMode === 'direct')
      ) {
        return state.visionMode
      }
      return 'unknown'
    }

    function selectedModelVisionSource(state, mainModel) {
      var selected = Array.isArray(state?.models) ? state.models.find((model) => model?.id === mainModel) : null
      return typeof selected?.visionCapabilitySource === 'string' ? selected.visionCapabilitySource : 'unknown'
    }

    function selectedModelProtocol(state, mainModel) {
      var selected = Array.isArray(state?.models) ? state.models.find((model) => model?.id === mainModel) : null
      if (typeof selected?.api === 'string' && selected.api) return selected.api
      if (mainModel === state?.mainModel && typeof state?.api === 'string') return state.api
      return ''
    }

    function modelRouteDescription(t, visionMode, mainModel, visionModel) {
      var template =
        visionMode === 'native'
          ? t.nativeVision
          : visionMode === 'bridge'
            ? t.bridgeVision
            : visionMode === 'unknown'
              ? t.unknownVision
              : t.directVision
      return template.replace('{mainModel}', mainModel || '—').replace('{visionModel}', visionModel || '—')
    }

    function activeSelectionFromStatus(status) {
      return {
        model: status?.activeMainModel || status?.mainModel || '',
        provider: status?.mainProvider || '',
      }
    }

    /**
     * Full-screen, fail-closed Desktop gate. It is deliberately plain DOM so
     * it mounts before React slots and cannot briefly expose the chat shell.
     * The API key lives only in the password input and the one POST request.
     */
    function registerAccessGate() {
      var root = document.body || document.documentElement
      if (!root || typeof document.createElement !== 'function' || typeof root.appendChild !== 'function')
        return () => {}
      var previous = document.getElementById?.('tokens-model-manager-gate')
      if (previous) previous.remove()
      var t = managerLabels()
      var overlay = document.createElement('div')
      overlay.id = 'tokens-model-manager-gate'
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')
      overlay.style.cssText =
        'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:24px;box-sizing:border-box;background:linear-gradient(145deg,var(--dsw-alias-bg-layer-1),var(--dsw-alias-bg-layer-1) 45%,var(--dsw-alias-bg-layer-2));font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--dsw-alias-label-primary)'
      var oldOverflow = document.documentElement?.style?.overflow || ''
      if (document.documentElement?.style) document.documentElement.style.overflow = 'hidden'
      root.appendChild(overlay)
      var closed = false

      function close() {
        if (closed) return
        closed = true
        overlay.remove()
        if (document.documentElement?.style) document.documentElement.style.overflow = oldOverflow
      }

      function node(tag, text, css) {
        var element = document.createElement(tag)
        if (text !== undefined) element.textContent = text
        if (css) element.style.cssText = css
        return element
      }

      function cardShell() {
        overlay.replaceChildren()
        var card = node(
          'div',
          undefined,
          'width:min(440px,100%);box-sizing:border-box;padding:32px;border:1px solid var(--dsw-alias-bg-layer-3);border-radius:20px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 24px 70px rgba(30,64,175,.16)',
        )
        var brand = node(
          'div',
          'TokensAPI',
          'font-size:14px;font-weight:750;letter-spacing:.12em;color:var(--dsw-alias-state-business-primary);margin-bottom:16px',
        )
        card.appendChild(brand)
        overlay.appendChild(card)
        return card
      }

      function renderChecking() {
        var card = cardShell()
        card.appendChild(node('h1', t.gateTitle, 'font-size:25px;line-height:1.25;margin:0 0 12px'))
        card.appendChild(node('p', t.checking, 'margin:0;color:var(--dsw-alias-label-secondary);line-height:1.6'))
      }

      function renderForm(status, errorMessage) {
        var card = cardShell()
        card.appendChild(node('h1', t.gateTitle, 'font-size:25px;line-height:1.25;margin:0 0 12px'))
        card.appendChild(
          node(
            'p',
            status?.configured && !status?.authenticated ? t.gateReverify : t.gateIntro,
            'margin:0 0 22px;color:var(--dsw-alias-label-secondary);line-height:1.6',
          ),
        )
        var form = node('form')
        var label = node('label', t.key, 'display:block;font-size:14px;font-weight:650;margin-bottom:8px')
        label.setAttribute('for', 'tokens-model-manager-key')
        var inputRow = node('div', undefined, 'display:flex;gap:8px')
        var input = node(
          'input',
          undefined,
          'min-width:0;flex:1;box-sizing:border-box;padding:12px 13px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;outline:none',
        )
        input.id = 'tokens-model-manager-key'
        input.name = 'apiKey'
        input.type = 'password'
        input.autocomplete = 'off'
        input.spellcheck = false
        var reveal = node(
          'button',
          t.show,
          'padding:0 13px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);cursor:pointer',
        )
        reveal.type = 'button'
        reveal.addEventListener('click', () => {
          var visible = input.type === 'text'
          input.type = visible ? 'password' : 'text'
          reveal.textContent = visible ? t.show : t.hide
          input.focus()
        })
        inputRow.appendChild(input)
        inputRow.appendChild(reveal)
        var message = node(
          'p',
          errorMessage || '',
          `min-height:21px;margin:10px 0;color:${errorMessage ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)'};font-size:13px;line-height:1.5`,
        )
        message.setAttribute(errorMessage ? 'role' : 'aria-live', errorMessage ? 'alert' : 'polite')
        var submit = node(
          'button',
          t.verify,
          'width:100%;padding:12px 16px;border:0;border-radius:10px;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-layer-2);font:inherit;font-weight:700;cursor:pointer',
        )
        submit.type = 'submit'
        form.appendChild(label)
        form.appendChild(inputRow)
        form.appendChild(message)
        form.appendChild(submit)
        form.addEventListener('submit', (event) => {
          event.preventDefault()
          var apiKey = input.value.trim()
          if (!apiKey) {
            message.textContent = t.missing
            message.style.color = 'var(--dsw-alias-state-error-primary)'
            return
          }
          input.disabled = true
          reveal.disabled = true
          submit.disabled = true
          submit.textContent = t.verifying
          message.textContent = ''
          managerFetch('/tokens/model-manager', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ apiKey: apiKey }),
          })
            .then((response) =>
              response
                .json()
                .catch(() => ({}))
                .then((body) => ({ response: response, body: body })),
            )
            .then(({ response, body }) => {
              input.value = ''
              if (!response.ok || body?.authenticated !== true) throw responseError(body, 'unauthenticated')
              close()
            })
            .catch((error) => {
              message.textContent = String(error.message || error)
              message.style.color = 'var(--dsw-alias-state-error-primary)'
              input.disabled = false
              reveal.disabled = false
              submit.disabled = false
              submit.textContent = t.verify
              input.focus()
            })
        })
        card.appendChild(form)
        setTimeout(() => input.focus(), 0)
      }

      renderChecking()
      managerFetch('/tokens/model-manager', { cache: 'no-store' })
        .then((response) =>
          response
            .json()
            .catch(() => ({}))
            .then((body) => ({ response: response, body: body })),
        )
        .then(({ response, body }) => {
          if (!response.ok) throw responseError(body)
          if (body?.authenticated === true) close()
          else renderForm(body, '')
        })
        .catch((error) => renderForm(null, String(error.message || error)))
      return close
    }

    // Bound the complete local request, including the response body. A proxy or
    // host that ignores abort must not leave the UI waiting forever.
    async function managerFetch(url, options = {}) {
      var controller = new AbortController()
      var signal = options.signal
      var cancel = () => controller.abort()
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
      var timer
      var rejectAbort
      var abort = () => rejectAbort(managerError('cancelled'))
      try {
        var stopped = new Promise((_, reject) => {
          rejectAbort = reject
          controller.signal.addEventListener('abort', abort, { once: true })
          if (controller.signal.aborted) abort()
          timer = setTimeout(() => {
            reject(managerError('timeout'))
            controller.abort()
          }, 25_000)
        })
        return await Promise.race([
          stopped,
          (async () => {
            var response = await fetch(url, { ...options, signal: controller.signal })
            var body = await response.json()
            // Every full status (GET or the one a POST answers with) says
            // whether a replaced-model notice is pending; feed the toast.
            if (response.ok && body?.provider === 'TokensAPI') modelNoticeFeed.accept(body)
            return { ok: response.ok, status: response.status, json: async () => body }
          })(),
        ])
      } catch (error) {
        if (error?.localized) throw error
        throw responseError({ code: error?.code, error: error?.message })
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        controller.signal.removeEventListener('abort', abort)
        controller.abort()
      }
    }

    function createManagerRequests() {
      var generation = 0
      var controller
      var disposed = false
      var scope = {
        active: false,
        cancel() {
          generation += 1
          controller?.abort()
          scope.active = false
        },
        dispose() {
          disposed = true
          scope.cancel()
        },
        mount() {
          disposed = false
        },
        async run(url, options, handlers = {}) {
          scope.cancel()
          if (disposed) return
          var current = generation
          var alive = () => !disposed && current === generation
          controller = new AbortController()
          scope.active = true
          handlers.start?.()
          try {
            var response = await managerFetch(url, { ...options, signal: controller.signal })
            var body = await response.json()
            if (!response.ok) throw responseError(body)
            if (alive()) await handlers.success?.(body, alive)
          } catch (error) {
            if (alive()) handlers.error?.(error)
          } finally {
            if (alive()) {
              scope.active = false
              handlers.finish?.()
            }
          }
        },
      }
      return scope
    }

    function ModelManagerSection(react, synchronizeMainSelection, synchronizeModelCatalog) {
      var h = react.createElement
      return function TokensModelManager() {
        var statePair = react.useState(null)
        var keyPair = react.useState('')
        var officialKeyPair = react.useState('')
        var fallbackBasePair = react.useState('')
        var fallbackModelPair = react.useState('')
        var fallbackModelsPair = react.useState([])
        var basePair = react.useState('')
        var mainPair = react.useState('')
        var protocolPair = react.useState('')
        var visionPair = react.useState('')
        var visionHandlingPair = react.useState('')
        var revealPair = react.useState(false)
        var officialRevealPair = react.useState(false)
        var officialPanelPair = react.useState(false)
        var pickerPair = react.useState('')
        var queryPair = react.useState('')
        var notePair = react.useState('')
        var busyPair = react.useState(false)
        var requests = react.useState(() => createManagerRequests())[0]
        var state = statePair[0]
        var apiKey = keyPair[0]
        var officialApiKey = officialKeyPair[0]
        var fallbackBaseURL = fallbackBasePair[0]
        var fallbackModel = fallbackModelPair[0]
        var fallbackModels = fallbackModelsPair[0]
        var baseURL = basePair[0]
        var mainModel = mainPair[0]
        var protocol = protocolPair[0]
        var visionModel = visionPair[0]
        var visionHandling = visionHandlingPair[0]
        var keyVisible = revealPair[0]
        var officialKeyVisible = officialRevealPair[0]
        var officialPanelOpen = officialPanelPair[0]
        var openPicker = pickerPair[0]
        var modelQuery = queryPair[0]
        var note = notePair[0]
        var busy = busyPair[0]
        var t = managerLabels()
        var acceptManagedCatalog = (body) => {
          if (Array.isArray(body?.models)) synchronizeModelCatalog?.(body.models)
        }
        // This state controls only which configuration page is visible. The
        // active route is tracked independently by state.channel.
        var officialPanel = officialPanelOpen
        var routeControl = routeControlState(state?.channel, officialPanel)
        var selectedVisionSource = selectedModelVisionSource(state, mainModel)
        var automaticVisionMode = selectedModelVisionMode(state, mainModel)
        // 'default': the model declares nothing and images go to it directly
        // (T0141). The user may still pick a mode; until then none is sent,
        // so the model keeps the inferred default and its image fallback.
        var visionChoosable =
          selectedVisionSource === 'unknown' ||
          selectedVisionSource === 'override' ||
          selectedVisionSource === 'default'
        var draftVisionMode = visionChoosable ? visionHandling || automaticVisionMode : automaticVisionMode
        var routeDescription = modelRouteDescription(t, draftVisionMode, mainModel, visionModel)
        var savedVisionHandling =
          selectedModelVisionSource(state, state?.mainModel) === 'override'
            ? selectedModelVisionMode(state, state?.mainModel)
            : ''
        var routingDirty =
          baseURL.trim() !== (state?.baseURL || '') ||
          mainModel !== state?.mainModel ||
          protocol !== state?.api ||
          visionModel !== state?.visionModel ||
          visionHandling !== savedVisionHandling
        var saveModelsDisabled =
          busy ||
          !baseURL.trim() ||
          !protocol ||
          draftVisionMode === 'unknown' ||
          !state?.modelsAvailable ||
          !routingDirty
        var fallbackDirty =
          fallbackBaseURL.trim() !== (state?.official?.baseURL || '') || fallbackModel !== state?.official?.mainModel

        var load = react.useCallback(
          () =>
            requests.run(
              '/tokens/model-manager',
              { cache: 'no-store' },
              {
                success: (body, alive) => {
                  acceptManagedCatalog(body)
                  statePair[1](body)
                  basePair[1](body.baseURL || '')
                  mainPair[1](body.mainModel || '')
                  protocolPair[1](body.api || '')
                  visionPair[1](body.visionModel || '')
                  visionHandlingPair[1](
                    selectedModelVisionSource(body, body.mainModel) === 'override'
                      ? selectedModelVisionMode(body, body.mainModel)
                      : '',
                  )
                  fallbackBasePair[1](body.official?.baseURL || 'https://api.deepseek.com')
                  fallbackModelsPair[1](Array.isArray(body.official?.models) ? body.official.models : [])
                  fallbackModelPair[1](body.official?.configured ? body.official?.mainModel || '' : '')
                  notePair[1]('')
                  if (body.authenticated === true) {
                    var selection = activeSelectionFromStatus(body)
                    return Promise.resolve(synchronizeMainSelection(selection.model, selection.provider)).catch(
                      (error) => {
                        if (alive()) notePair[1](`${t.sessionSwitchFailed}${String(error.message || error)}`)
                      },
                    )
                  }
                },
                error: (error) => notePair[1](String(error.message || error)),
              },
            ),
          [],
        )

        react.useEffect(() => {
          requests.mount()
          load()
          return () => requests.dispose()
        }, [load])

        // Local status makes the fallback panel reachable immediately. Refresh
        // the primary catalog separately, and cancel it when opening fallback.
        react.useEffect(() => {
          if (officialPanelOpen || !state?.authenticated || state.modelsAvailable) return undefined
          requests.run(
            '/tokens/model-manager?refresh=1',
            { cache: 'no-store' },
            {
              success: (body, alive) => {
                acceptManagedCatalog(body)
                statePair[1](body)
                if (body.modelListError)
                  notePair[1](responseError({ code: body.modelListErrorCode, error: body.modelListError }).message)
                if (modelNoticeOf(body)) {
                  // This refresh replaced a model the catalogue dropped. The
                  // drafts still hold the old one; saving them would fail.
                  mainPair[1](body.mainModel || '')
                  protocolPair[1](body.api || '')
                  visionPair[1](body.visionModel || '')
                  fallbackModelPair[1](body.official?.configured ? body.official?.mainModel || '' : '')
                  if (body.authenticated === true) {
                    var selection = activeSelectionFromStatus(body)
                    return Promise.resolve(synchronizeMainSelection(selection.model, selection.provider)).catch(
                      (error) => {
                        if (alive()) notePair[1](`${t.sessionSwitchFailed}${String(error.message || error)}`)
                      },
                    )
                  }
                }
              },
              error: (error) => notePair[1](String(error.message || error)),
            },
          )
          return () => requests.cancel()
        }, [officialPanelOpen, state?.authenticated])

        var dismissNotice = (notice) => {
          managerFetch('/tokens/model-manager', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'dismissModelNotice', id: notice.id }),
          })
            .then((response) => response.json().then((body) => ({ response, body })))
            .then(({ response, body }) => {
              if (response.ok && body?.provider === 'TokensAPI') statePair[1](body)
            })
            .catch((error) => notePair[1](String(error.message || error)))
        }

        // The conversation picker can change the shared main model while this
        // page remains mounted. Reload the status so the settings controls
        // always reflect the same durable selection.
        react.useEffect(() => {
          if (typeof document?.addEventListener !== 'function') return undefined
          var onSelectionChanged = () => {
            if (!requests.active) load()
          }
          document.addEventListener('tokens-model-manager-selection-changed', onSelectionChanged)
          return () => document.removeEventListener('tokens-model-manager-selection-changed', onSelectionChanged)
        }, [load])

        var save = (event) => {
          event.preventDefault()
          if (!apiKey.trim() || busy) return
          busyPair[1](true)
          notePair[1]('')
          managerFetch('/tokens/model-manager', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ apiKey: apiKey }),
          })
            .then((response) =>
              response.json().then((body) => {
                if (!response.ok) throw responseError(body, 'save')
                return body
              }),
            )
            .then((body) => {
              acceptManagedCatalog(body)
              statePair[1](body)
              basePair[1](body.baseURL || '')
              mainPair[1](body.mainModel || '')
              protocolPair[1](body.api || '')
              visionPair[1](body.visionModel || '')
              visionHandlingPair[1](
                selectedModelVisionSource(body, body.mainModel) === 'override'
                  ? selectedModelVisionMode(body, body.mainModel)
                  : '',
              )
              keyPair[1]('')
              revealPair[1](false)
              var selection = activeSelectionFromStatus(body)
              return Promise.resolve(synchronizeMainSelection(selection.model, selection.provider))
                .then(() => notePair[1](t.ready))
                .catch((error) => notePair[1](`${t.sessionSwitchFailed}${String(error.message || error)}`))
            })
            .catch((error) => {
              notePair[1](String(error.message || error))
            })
            .finally(() => {
              busyPair[1](false)
            })
        }

        var saveModels = (event) => {
          event.preventDefault()
          if (
            !baseURL.trim() ||
            !mainModel ||
            !protocol ||
            !visionModel ||
            draftVisionMode === 'unknown' ||
            busy ||
            !state?.modelsAvailable
          )
            return
          busyPair[1](true)
          notePair[1]('')
          managerFetch('/tokens/model-manager', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              baseURL: baseURL,
              mainModel: mainModel,
              api: protocol,
              visionModel: visionModel,
              visionMode: selectedVisionSource === 'default' ? visionHandling : draftVisionMode,
            }),
          })
            .then((response) =>
              response.json().then((body) => {
                if (!response.ok) throw responseError(body, 'save')
                return body
              }),
            )
            .then((body) => {
              acceptManagedCatalog(body)
              statePair[1](body)
              basePair[1](body.baseURL || '')
              mainPair[1](body.mainModel || '')
              protocolPair[1](body.api || '')
              visionPair[1](body.visionModel || '')
              visionHandlingPair[1](
                selectedModelVisionSource(body, body.mainModel) === 'override'
                  ? selectedModelVisionMode(body, body.mainModel)
                  : '',
              )
              var selection = activeSelectionFromStatus(body)
              return Promise.resolve(synchronizeMainSelection(selection.model, selection.provider))
                .then(() => notePair[1](t.modelsSaved))
                .catch((error) => notePair[1](`${t.sessionSwitchFailed}${String(error.message || error)}`))
            })
            .catch((error) => notePair[1](String(error.message || error)))
            .finally(() => busyPair[1](false))
        }

        var fetchStoredKey = () =>
          managerFetch('/tokens/model-manager', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'revealApiKey' }),
          }).then((response) =>
            response.json().then((body) => {
              if (!response.ok || typeof body.apiKey !== 'string') throw responseError(body)
              keyPair[1](body.apiKey)
              return body.apiKey
            }),
          )

        var toggleKey = () => {
          if (busy) return
          if (apiKey) {
            revealPair[1](!keyVisible)
            return
          }
          busyPair[1](true)
          notePair[1]('')
          fetchStoredKey()
            .then(() => revealPair[1](true))
            .catch((error) => notePair[1](String(error.message || error)))
            .finally(() => busyPair[1](false))
        }

        var copyKey = () => {
          if (busy) return
          busyPair[1](true)
          notePair[1]('')
          Promise.resolve(apiKey || fetchStoredKey())
            .then((value) => {
              if (typeof navigator.clipboard?.writeText !== 'function') throw new Error(t.copyFailed)
              return navigator.clipboard.writeText(value)
            })
            .then(() => notePair[1](t.copied))
            .catch((error) => notePair[1](String(error.message || error)))
            .finally(() => busyPair[1](false))
        }

        var postManager = (payload) =>
          managerFetch('/tokens/model-manager', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }).then(async (response) => {
            var body = await response.json()
            if (!response.ok) throw responseError(body)
            return body
          })

        var performFallback = (payload, success, loading = '') =>
          requests.run(
            '/tokens/model-manager',
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            },
            {
              start: () => {
                busyPair[1](true)
                notePair[1](loading)
              },
              success,
              error: (error) => notePair[1](String(error.message || error)),
              finish: () => busyPair[1](false),
            },
          )

        var fetchOfficialKey = () =>
          postManager({ action: 'revealOfficialApiKey' }).then((body) => {
            if (typeof body.apiKey !== 'string') throw new Error('load failed')
            officialKeyPair[1](body.apiKey)
            return body.apiKey
          })

        var toggleOfficialKey = () => {
          if (busy) return
          if (officialApiKey) {
            officialRevealPair[1](!officialKeyVisible)
            return
          }
          busyPair[1](true)
          notePair[1]('')
          fetchOfficialKey()
            .then(() => officialRevealPair[1](true))
            .catch((error) => notePair[1](String(error.message || error)))
            .finally(() => busyPair[1](false))
        }

        var copyOfficialKey = () => {
          if (busy) return
          busyPair[1](true)
          notePair[1]('')
          Promise.resolve(officialApiKey || fetchOfficialKey())
            .then((value) => {
              if (typeof navigator.clipboard?.writeText !== 'function') throw new Error(t.copyFailed)
              return navigator.clipboard.writeText(value)
            })
            .then(() => notePair[1](t.copied))
            .catch((error) => notePair[1](String(error.message || error)))
            .finally(() => busyPair[1](false))
        }

        var clearFallbackModels = () => {
          requests.cancel()
          busyPair[1](false)
          fallbackModelsPair[1]([])
          fallbackModelPair[1]('')
          pickerPair[1]('')
          queryPair[1]('')
          notePair[1]('')
        }

        var discoverFallbackModels = () => {
          if (
            busy ||
            requests.active ||
            !fallbackBaseURL.trim() ||
            (!officialApiKey.trim() && !state?.official?.configured)
          )
            return
          return performFallback(
            {
              action: 'discoverFallback',
              baseURL: fallbackBaseURL,
              ...(officialApiKey.trim() ? { apiKey: officialApiKey } : {}),
            },
            (body) => {
              var models = Array.isArray(body.models) ? body.models : []
              if (models.length === 0) throw new Error(t.modelsUnavailable)
              fallbackModelsPair[1](models)
              fallbackModelPair[1](models[0].id)
              notePair[1](t.officialModelsLoaded.replace('{count}', String(models.length)))
            },
            '正在获取模型…',
          )
        }

        var switchOfficial = (event) => {
          event?.preventDefault?.()
          if (
            busy ||
            requests.active ||
            !fallbackBaseURL.trim() ||
            !fallbackModel ||
            !fallbackModels.some((model) => model.id === fallbackModel) ||
            (!officialApiKey.trim() && !state?.official?.configured)
          )
            return
          var changed = fallbackDirty || Boolean(officialApiKey.trim())
          return performFallback(
            changed
              ? {
                  action: 'configureFallback',
                  baseURL: fallbackBaseURL,
                  mainModel: fallbackModel,
                  ...(officialApiKey.trim() ? { apiKey: officialApiKey } : {}),
                }
              : { action: 'switchOfficial' },
            async (body, alive) => {
              acceptManagedCatalog(body)
              officialKeyPair[1]('')
              officialRevealPair[1](false)
              fallbackBasePair[1](body.official?.baseURL || fallbackBaseURL)
              fallbackModelPair[1](body.official?.mainModel || fallbackModel)
              fallbackModelsPair[1](Array.isArray(body.official?.models) ? body.official.models : [])
              statePair[1](body)
              var selection = activeSelectionFromStatus(body)
              await synchronizeMainSelection(selection.model, selection.provider)
              if (alive()) notePair[1](t.officialActive)
            },
          )
        }

        var switchTokens = () => {
          if (busy || requests.active) return
          if (state?.channel !== 'official') {
            notePair[1]('')
            return
          }
          return performFallback({ action: 'switchTokensAPI' }, async (body, alive) => {
            acceptManagedCatalog(body)
            statePair[1](body)
            var selection = activeSelectionFromStatus(body)
            await synchronizeMainSelection(selection.model, selection.provider)
            if (alive()) {
              notePair[1](t.ready)
              officialPanelPair[1](false)
            }
          })
        }

        var fallbackRouteAction = () => {
          if (!state) return null
          var switchFallbackDisabled =
            busy ||
            !fallbackBaseURL.trim() ||
            !fallbackModel ||
            !fallbackModels.some((model) => model.id === fallbackModel) ||
            (!officialApiKey.trim() && !state.official?.configured) ||
            (officialApiKey.trim() && state.official?.writable === false)
          var saveFallbackDraft = Boolean(officialApiKey.trim() || fallbackDirty)
          var returnToTokens = state.channel === 'official' && !saveFallbackDraft
          var actionDisabled = busy || (!returnToTokens && switchFallbackDisabled)
          var actionLabel = returnToTokens ? t.backTokens : saveFallbackDraft ? t.officialSave : t.officialSwitch
          var performFallbackRouteAction = returnToTokens ? switchTokens : switchOfficial

          return h(
            'button',
            {
              type: 'button',
              disabled: actionDisabled,
              onClick: performFallbackRouteAction,
              style: {
                marginTop: 16,
                padding: '9px 16px',
                border: 0,
                borderRadius: 8,
                cursor: actionDisabled ? 'not-allowed' : 'pointer',
                background: 'var(--dsw-alias-state-business-primary)',
                color: '#fff',
                fontWeight: 700,
                boxShadow: actionDisabled ? 'none' : '0 1px 3px rgba(0, 0, 0, 0.18)',
                opacity: actionDisabled ? 0.5 : 1,
              },
            },
            actionLabel,
          )
        }

        // Shown until the user saves the page or presses "Got it": the toast is
        // transient, this is where the replacement stays explained.
        var modelNoticeBanner = () => {
          var notice = modelNoticeOf(state)
          if (!notice) return null
          return h(
            'div',
            {
              role: 'status',
              'data-tokens-model-notice': notice.id,
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 16,
                marginBottom: 16,
                padding: '12px 16px',
                border: '1px solid var(--dsw-alias-state-warn-primary, #d97706)',
                borderRadius: 12,
                background: 'var(--dsw-alias-bg-layer-2)',
                color: 'var(--dsw-alias-label-primary)',
                fontSize: 13,
              },
            },
            h(
              'div',
              null,
              modelNoticeLines(t, notice).map((line) => h('div', { key: line }, line)),
            ),
            h(
              'button',
              {
                type: 'button',
                onClick: () => dismissNotice(notice),
                style: {
                  flex: 'none',
                  padding: '6px 12px',
                  border: '1px solid var(--dsw-alias-border-l2, #ddd)',
                  borderRadius: 8,
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                },
              },
              t.offlineDismiss,
            ),
          )
        }

        var routeStatusCard = () => {
          if (!state) return null
          var currentRouteName = routeControl.activeChannel === 'official' ? t.fallbackRoute : t.tokensRoute
          var showReturnAction = !officialPanel && routeControl.action === 'switchTokensAPI'

          return h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 16,
                marginBottom: 16,
                padding: '12px 16px',
                border: '1px solid var(--dsw-alias-border-l2, #ddd)',
                borderRadius: 12,
                background: 'var(--dsw-alias-bg-layer-2)',
              },
            },
            h(
              'div',
              { style: { minWidth: 0 } },
              h(
                'span',
                { style: { color: 'var(--dsw-alias-label-secondary, #666)', marginRight: 8 } },
                `${t.currentRoute}：`,
              ),
              h('strong', null, currentRouteName),
            ),
            showReturnAction
              ? h(
                  'button',
                  {
                    type: 'button',
                    disabled: busy,
                    onClick: switchTokens,
                    style: {
                      flexShrink: 0,
                      padding: '8px 14px',
                      border: 0,
                      borderRadius: 8,
                      cursor: busy ? 'wait' : 'pointer',
                      background: 'var(--dsw-alias-state-business-primary)',
                      color: '#fff',
                      fontWeight: 700,
                      boxShadow: busy ? 'none' : '0 1px 3px rgba(0, 0, 0, 0.18)',
                      opacity: busy ? 0.5 : 1,
                    },
                  },
                  t.backTokens,
                )
              : routeControl.pageActive
                ? h(
                    'span',
                    {
                      style: {
                        flexShrink: 0,
                        color: 'var(--dsw-alias-state-success-primary)',
                        fontWeight: 700,
                      },
                    },
                    t.routeActive,
                  )
                : null,
          )
        }

        var endpointRow = (value, setValue) => {
          var currentValue = value === undefined ? baseURL : value
          var updateValue = setValue || basePair[1]
          return h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: '120px 1fr', gap: 12, padding: '8px 0' } },
            h('span', { style: { color: 'var(--dsw-alias-label-secondary, #666)', paddingTop: 10 } }, t.endpoint),
            h('input', {
              type: 'url',
              value: currentValue,
              disabled: busy,
              spellCheck: false,
              autoCapitalize: 'none',
              onChange: (event) => updateValue(event.target.value),
              style: {
                width: '100%',
                minWidth: 0,
                minHeight: 44,
                boxSizing: 'border-box',
                padding: '9px 12px',
                borderRadius: 10,
                border: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l2))',
                background: 'var(--dsw-alias-background-layer-1, var(--dsw-alias-bg-layer-2))',
                color: 'inherit',
                font: 'inherit',
                outline: 'none',
              },
            }),
          )
        }

        var modelRow = (label, value, setValue, pickerId, modelSource, modelsEnabled) => {
          var expanded = openPicker === pickerId
          var query = modelQuery.trim().toLowerCase()
          var models = (modelSource || state?.models || []).filter((model) => {
            if (!query) return true
            return `${model.id} ${model.name || ''}`.toLowerCase().includes(query)
          })
          return h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: '120px 1fr', gap: 12, padding: '8px 0' } },
            h('span', { style: { color: 'var(--dsw-alias-label-secondary, #666)', paddingTop: 10 } }, label),
            h(
              'div',
              {
                style: { position: 'relative', minWidth: 0 },
                onBlur: (event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) pickerPair[1]('')
                },
              },
              h(
                'button',
                {
                  type: 'button',
                  disabled: busy || (modelsEnabled === undefined ? !state?.modelsAvailable : !modelsEnabled),
                  'aria-expanded': expanded,
                  onClick: () => {
                    pickerPair[1](expanded ? '' : pickerId)
                    queryPair[1]('')
                  },
                  style: {
                    width: '100%',
                    minHeight: 44,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '9px 12px',
                    borderRadius: 10,
                    border: `1px solid ${expanded ? 'var(--dsw-alias-primary, var(--dsw-alias-state-business-primary))' : 'var(--dsw-alias-border-l2, var(--dsw-alias-border-l2))'}`,
                    background: 'var(--dsw-alias-background-layer-1, var(--dsw-alias-bg-layer-2))',
                    color: 'inherit',
                    font: 'inherit',
                    textAlign: 'left',
                    cursor: 'pointer',
                    boxShadow: expanded ? '0 0 0 3px rgba(49,87,213,.10)' : 'none',
                  },
                },
                h(
                  'span',
                  { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  value || '—',
                ),
                h(
                  'span',
                  {
                    'aria-hidden': 'true',
                    style: {
                      color: 'var(--dsw-alias-label-secondary, #666)',
                      transform: expanded ? 'rotate(180deg)' : 'none',
                      transition: 'transform .15s ease',
                    },
                  },
                  '⌄',
                ),
              ),
              expanded
                ? h(
                    'div',
                    {
                      style: {
                        position: 'absolute',
                        zIndex: 50,
                        top: 'calc(100% + 6px)',
                        left: 0,
                        right: 0,
                        padding: 8,
                        border: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l2))',
                        borderRadius: 12,
                        background: 'var(--dsw-alias-background-layer-1, var(--dsw-alias-bg-layer-2))',
                        boxShadow: '0 14px 36px rgba(15,23,42,.14)',
                      },
                    },
                    h('input', {
                      value: modelQuery,
                      placeholder: t.searchModels,
                      onChange: (event) => queryPair[1](event.target.value),
                      style: {
                        width: '100%',
                        boxSizing: 'border-box',
                        padding: '9px 10px',
                        marginBottom: 6,
                        border: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l2))',
                        borderRadius: 8,
                        background: 'var(--dsw-alias-background-layer-1, var(--dsw-alias-bg-layer-2))',
                        color: 'inherit',
                        font: 'inherit',
                        outline: 'none',
                      },
                    }),
                    h(
                      'div',
                      { style: { maxHeight: 260, overflowY: 'auto', padding: '2px 0' } },
                      models.length === 0
                        ? h(
                            'div',
                            { style: { padding: '12px 10px', color: 'var(--dsw-alias-label-secondary, #666)' } },
                            t.noModels,
                          )
                        : models.map((model) =>
                            h(
                              'button',
                              {
                                key: model.id,
                                type: 'button',
                                onClick: () => {
                                  setValue(model.id)
                                  pickerPair[1]('')
                                  queryPair[1]('')
                                  notePair[1]('')
                                },
                                style: {
                                  width: '100%',
                                  display: 'block',
                                  padding: '9px 10px',
                                  border: 0,
                                  borderRadius: 8,
                                  background:
                                    model.id === value
                                      ? 'var(--dsw-alias-background-selected, var(--dsw-alias-bg-layer-1))'
                                      : 'transparent',
                                  color: 'inherit',
                                  font: 'inherit',
                                  textAlign: 'left',
                                  cursor: 'pointer',
                                },
                              },
                              model.name && model.name !== model.id
                                ? h(
                                    'span',
                                    null,
                                    h('span', { style: { display: 'block' } }, model.name),
                                    h(
                                      'code',
                                      { style: { color: 'var(--dsw-alias-label-secondary, #666)', fontSize: 12 } },
                                      model.id,
                                    ),
                                  )
                                : model.id,
                            ),
                          ),
                    ),
                  )
                : null,
            ),
          )
        }

        var protocolRow = () => {
          var selected = Array.isArray(state?.models) ? state.models.find((model) => model?.id === mainModel) : null
          var protocols = Array.isArray(selected?.protocols) ? selected.protocols : []
          return h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: '120px 1fr', gap: 12, padding: '8px 0' } },
            h('span', { style: { color: 'var(--dsw-alias-label-secondary, #666)', paddingTop: 10 } }, t.protocol),
            h(
              'div',
              null,
              h(
                'div',
                {
                  role: 'radiogroup',
                  'aria-label': t.protocol,
                  style: {
                    display: 'grid',
                    gridTemplateColumns: `repeat(${Math.max(protocols.length, 1)}, minmax(0, 1fr))`,
                    gap: 6,
                    padding: 4,
                    border: '1px solid var(--dsw-alias-border-l2, #ddd)',
                    borderRadius: 10,
                    background: 'var(--dsw-alias-bg-layer-2)',
                  },
                },
                protocols.map((option) =>
                  h(
                    'button',
                    {
                      key: option.id,
                      type: 'button',
                      role: 'radio',
                      'aria-checked': protocol === option.id,
                      disabled: busy || protocols.length < 2,
                      onClick: () => {
                        protocolPair[1](option.id)
                        notePair[1]('')
                      },
                      style: {
                        minHeight: 36,
                        padding: '7px 10px',
                        border:
                          protocol === option.id
                            ? '1px solid var(--dsw-alias-state-business-primary)'
                            : '1px solid transparent',
                        borderRadius: 7,
                        background:
                          protocol === option.id
                            ? 'var(--dsw-alias-background-selected, var(--dsw-alias-bg-layer-1))'
                            : 'transparent',
                        color: 'inherit',
                        font: 'inherit',
                        fontWeight: protocol === option.id ? 700 : 500,
                        cursor: busy || protocols.length < 2 ? 'default' : 'pointer',
                      },
                    },
                    option.label || option.id,
                  ),
                ),
              ),
              h(
                'p',
                { style: { margin: '6px 2px 0', color: 'var(--dsw-alias-label-secondary, #666)', fontSize: 12 } },
                t.protocolHint,
              ),
            ),
          )
        }

        var visionHandlingRow = () => {
          if (!visionChoosable) return null
          var options = [
            { id: 'native', label: t.nativeImageChoice },
            { id: 'bridge', label: t.bridgeImageChoice },
          ]
          return h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: '120px 1fr', gap: 12, padding: '8px 0' } },
            h('span', { style: { color: 'var(--dsw-alias-label-secondary, #666)', paddingTop: 10 } }, t.imageHandling),
            h(
              'div',
              {
                role: 'radiogroup',
                'aria-label': t.imageHandling,
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                  gap: 6,
                  padding: 4,
                  border: '1px solid var(--dsw-alias-border-l2, #ddd)',
                  borderRadius: 10,
                  background: 'var(--dsw-alias-bg-layer-2)',
                },
              },
              options.map((option) =>
                h(
                  'button',
                  {
                    key: option.id,
                    type: 'button',
                    role: 'radio',
                    'aria-checked': draftVisionMode === option.id,
                    disabled: busy,
                    onClick: () => {
                      visionHandlingPair[1](option.id)
                      notePair[1]('')
                    },
                    style: {
                      minHeight: 36,
                      padding: '7px 10px',
                      border:
                        draftVisionMode === option.id
                          ? '1px solid var(--dsw-alias-state-business-primary)'
                          : '1px solid transparent',
                      borderRadius: 7,
                      background:
                        draftVisionMode === option.id
                          ? 'var(--dsw-alias-background-selected, var(--dsw-alias-bg-layer-1))'
                          : 'transparent',
                      color: 'inherit',
                      font: 'inherit',
                      fontWeight: draftVisionMode === option.id ? 700 : 500,
                      cursor: busy ? 'default' : 'pointer',
                    },
                  },
                  option.label,
                ),
              ),
            ),
          )
        }

        var routeNote = () =>
          h(
            'div',
            {
              style: {
                margin: '8px 0',
                padding: '10px 12px',
                borderRadius: 10,
                background: 'var(--dsw-alias-bg-layer-2)',
                color: 'var(--dsw-alias-label-secondary)',
                fontSize: 13,
                lineHeight: 1.5,
              },
            },
            routeDescription,
          )

        return h(
          'div',
          { style: { maxWidth: 760, padding: '8px 0 32px' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 } },
            h('h2', { style: { margin: '0 0 8px' } }, officialPanel ? t.officialTitle : t.title),
            h(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => {
                  requests.cancel()
                  busyPair[1](false)
                  officialPanelPair[1](!officialPanel)
                  notePair[1]('')
                },
                style: {
                  padding: 0,
                  border: 0,
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-secondary, #666)',
                  font: 'inherit',
                  fontSize: 13,
                  cursor: 'pointer',
                  textDecoration: 'underline',
                  textUnderlineOffset: 3,
                },
              },
              officialPanel ? t.tokensEntry : t.officialEntry,
            ),
          ),
          h(
            'p',
            { style: { margin: '0 0 20px', color: 'var(--dsw-alias-label-secondary, #666)' } },
            officialPanel ? t.officialIntro : t.intro,
          ),
          modelNoticeBanner(),
          routeStatusCard(),
          !officialPanel && state
            ? h(
                'div',
                {
                  style: {
                    border: '1px solid var(--dsw-alias-border-l2, #ddd)',
                    borderRadius: 12,
                    padding: 16,
                    marginBottom: 16,
                  },
                },
                h(
                  'form',
                  { onSubmit: saveModels },
                  endpointRow(),
                  modelRow(
                    t.main,
                    mainModel,
                    (value) => {
                      mainPair[1](value)
                      protocolPair[1](selectedModelProtocol(state, value))
                      visionHandlingPair[1](
                        selectedModelVisionSource(state, value) === 'override'
                          ? selectedModelVisionMode(state, value)
                          : '',
                      )
                    },
                    'main',
                  ),
                  protocolRow(),
                  visionHandlingRow(),
                  draftVisionMode === 'bridge'
                    ? modelRow(t.vision, visionModel, visionPair[1], 'vision', visionCandidates(state))
                    : null,
                  routeNote(),
                  !state.modelsAvailable
                    ? h(
                        'p',
                        { style: { margin: '8px 0', color: 'var(--dsw-alias-state-error-primary)', fontSize: 13 } },
                        state.modelListError
                          ? responseError({ code: state.modelListErrorCode, error: state.modelListError }).message
                          : t.modelsUnavailable,
                      )
                    : null,
                  h(
                    'button',
                    {
                      type: 'submit',
                      disabled: saveModelsDisabled,
                      style: {
                        marginTop: 10,
                        padding: '9px 16px',
                        border: 0,
                        borderRadius: 8,
                        cursor: saveModelsDisabled ? 'not-allowed' : 'pointer',
                        background: 'var(--dsw-alias-state-business-primary)',
                        color: '#fff',
                        fontWeight: 700,
                        boxShadow: saveModelsDisabled ? 'none' : '0 1px 3px rgba(0, 0, 0, 0.18)',
                        opacity: saveModelsDisabled ? 0.5 : 1,
                      },
                    },
                    busy ? t.saving : t.saveModels,
                  ),
                ),
              )
            : null,
          !officialPanel
            ? h(
                'form',
                {
                  onSubmit: save,
                  style: { border: '1px solid var(--dsw-alias-border-l2, #ddd)', borderRadius: 12, padding: 16 },
                },
                h(
                  'div',
                  {
                    style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
                  },
                  h('strong', null, t.key),
                  h(
                    'span',
                    {
                      style: {
                        color: state?.authenticated
                          ? 'var(--dsw-alias-state-success-primary)'
                          : 'var(--dsw-alias-state-error-primary)',
                      },
                    },
                    state?.authenticated ? t.ready : t.missing,
                  ),
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8, marginBottom: 10 } },
                  h('input', {
                    value: apiKey,
                    disabled: busy || (state && state.writable === false),
                    placeholder: state?.configured ? t.maskedKey : t.key,
                    onChange: (event) => {
                      keyPair[1](event.target.value)
                      notePair[1]('')
                    },
                    style: {
                      width: '100%',
                      minWidth: 0,
                      flex: 1,
                      boxSizing: 'border-box',
                      padding: '10px 12px',
                      borderRadius: 8,
                      border: '1px solid var(--dsw-alias-border-l2, #ccc)',
                      ...(keyVisible ? { WebkitTextSecurity: 'none' } : secretFieldProps().style || {}),
                    },
                    type: keyVisible ? 'text' : secretFieldProps().type,
                    autoComplete: 'off',
                    autoCorrect: 'off',
                    autoCapitalize: 'off',
                    spellCheck: false,
                  }),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: busy || !state?.configured,
                      onClick: toggleKey,
                      style: {
                        padding: '0 13px',
                        border: '1px solid var(--dsw-alias-border-l2, #ccc)',
                        borderRadius: 8,
                        background: 'var(--dsw-alias-background-layer-1, var(--dsw-alias-bg-layer-2))',
                        color: 'inherit',
                        cursor: 'pointer',
                      },
                    },
                    keyVisible ? t.hide : t.show,
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: busy || !state?.configured,
                      onClick: copyKey,
                      style: {
                        padding: '0 13px',
                        border: '1px solid var(--dsw-alias-border-l2, #ccc)',
                        borderRadius: 8,
                        background: 'var(--dsw-alias-background-layer-1, var(--dsw-alias-bg-layer-2))',
                        color: 'inherit',
                        cursor: 'pointer',
                      },
                    },
                    t.copy,
                  ),
                ),
                state?.configured
                  ? h(
                      'p',
                      {
                        style: {
                          margin: '-2px 0 8px',
                          fontSize: 13,
                          color: 'var(--dsw-alias-label-secondary, #666)',
                        },
                      },
                      t.keyHint,
                    )
                  : null,
                h(
                  'p',
                  {
                    style: {
                      minHeight: 20,
                      margin: '0 0 10px',
                      fontSize: 13,
                      color: note ? 'var(--dsw-alias-label-secondary, #666)' : 'transparent',
                    },
                    role: 'status',
                  },
                  note || '.',
                ),
                h(
                  'button',
                  {
                    type: 'submit',
                    disabled: busy || !apiKey.trim() || (state && state.writable === false),
                    style: {
                      padding: '9px 16px',
                      border: 0,
                      borderRadius: 8,
                      cursor: busy || !apiKey.trim() || (state && state.writable === false) ? 'not-allowed' : 'pointer',
                      background: 'var(--dsw-alias-state-business-primary)',
                      color: '#fff',
                      fontWeight: 700,
                      boxShadow:
                        busy || !apiKey.trim() || (state && state.writable === false)
                          ? 'none'
                          : '0 1px 3px rgba(0, 0, 0, 0.18)',
                      opacity: busy || !apiKey.trim() || (state && state.writable === false) ? 0.5 : 1,
                    },
                  },
                  busy ? t.saving : t.save,
                ),
              )
            : null,
          officialPanel && state
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column' } },
                h(
                  'div',
                  {
                    style: {
                      order: 2,
                      border: '1px solid var(--dsw-alias-border-l2, #ddd)',
                      borderRadius: 12,
                      padding: 16,
                    },
                  },
                  endpointRow(fallbackBaseURL, (value) => {
                    fallbackBasePair[1](value)
                    clearFallbackModels()
                  }),
                  modelRow(
                    t.main,
                    fallbackModel,
                    fallbackModelPair[1],
                    'fallback-main',
                    fallbackModels,
                    fallbackModels.length > 0,
                  ),
                  h(
                    'div',
                    {
                      style: {
                        marginTop: 8,
                        padding: '10px 12px',
                        borderRadius: 10,
                        background: 'var(--dsw-alias-bg-layer-2)',
                        color: 'var(--dsw-alias-label-secondary, #666)',
                        fontSize: 13,
                        lineHeight: 1.5,
                      },
                    },
                    t.officialVision
                      .replace('{mainModel}', fallbackModel || '—')
                      .replace('{visionModel}', visionModel || state.visionModel || '—'),
                  ),
                  fallbackRouteAction(),
                ),
                h(
                  'div',
                  {
                    style: {
                      order: 1,
                      border: '1px solid var(--dsw-alias-border-l2, #ddd)',
                      borderRadius: 12,
                      padding: 16,
                      marginBottom: 16,
                    },
                  },
                  h(
                    'div',
                    {
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        marginBottom: 12,
                      },
                    },
                    h('strong', null, t.officialKey),
                    h(
                      'span',
                      {
                        style: {
                          color: state.official?.active
                            ? 'var(--dsw-alias-state-success-primary)'
                            : state.official?.configured
                              ? 'var(--dsw-alias-label-secondary, #666)'
                              : 'var(--dsw-alias-state-error-primary)',
                        },
                      },
                      state.official?.active ? t.officialActive : state.official?.configured ? t.ready : t.missing,
                    ),
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 8, marginBottom: 10 } },
                    h('input', {
                      value: officialApiKey,
                      disabled: busy || state.official?.writable === false,
                      placeholder: state.official?.configured ? t.maskedKey : t.officialKey,
                      onChange: (event) => {
                        officialKeyPair[1](event.target.value)
                        clearFallbackModels()
                      },
                      style: {
                        width: '100%',
                        minWidth: 0,
                        flex: 1,
                        boxSizing: 'border-box',
                        padding: '10px 12px',
                        borderRadius: 8,
                        border: '1px solid var(--dsw-alias-border-l2, #ccc)',
                        ...(officialKeyVisible ? { WebkitTextSecurity: 'none' } : secretFieldProps().style || {}),
                      },
                      type: officialKeyVisible ? 'text' : secretFieldProps().type,
                      autoComplete: 'off',
                      autoCorrect: 'off',
                      autoCapitalize: 'off',
                      spellCheck: false,
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        disabled: busy || (!state.official?.configured && !officialApiKey),
                        onClick: toggleOfficialKey,
                        style: {
                          padding: '0 13px',
                          border: '1px solid var(--dsw-alias-border-l2, #ccc)',
                          borderRadius: 8,
                          background: 'var(--dsw-alias-background-layer-1, var(--dsw-alias-bg-layer-2))',
                          color: 'inherit',
                          cursor: 'pointer',
                        },
                      },
                      officialKeyVisible ? t.hide : t.show,
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        disabled: busy || (!state.official?.configured && !officialApiKey),
                        onClick: copyOfficialKey,
                        style: {
                          padding: '0 13px',
                          border: '1px solid var(--dsw-alias-border-l2, #ccc)',
                          borderRadius: 8,
                          background: 'var(--dsw-alias-background-layer-1, var(--dsw-alias-bg-layer-2))',
                          color: 'inherit',
                          cursor: 'pointer',
                        },
                      },
                      t.copy,
                    ),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled:
                        busy || !fallbackBaseURL.trim() || (!officialApiKey.trim() && !state.official?.configured),
                      onClick: discoverFallbackModels,
                      style: {
                        marginTop: 2,
                        padding: '9px 16px',
                        border: '1px solid var(--dsw-alias-border-l2, #ccc)',
                        borderRadius: 8,
                        cursor: 'pointer',
                        background: 'var(--dsw-alias-background-layer-1, var(--dsw-alias-bg-layer-2))',
                        color: 'inherit',
                        fontWeight: 700,
                        opacity:
                          busy || !fallbackBaseURL.trim() || (!officialApiKey.trim() && !state.official?.configured)
                            ? 0.5
                            : 1,
                      },
                    },
                    busy ? t.officialFetchingModels : t.officialFetchModels,
                  ),
                  h(
                    'p',
                    {
                      style: {
                        minHeight: 20,
                        margin: '10px 0 0',
                        fontSize: 13,
                        color: 'var(--dsw-alias-label-secondary, #666)',
                      },
                      role: 'status',
                    },
                    note || t.officialModelsHint,
                  ),
                ),
              )
            : null,
        )
      }
    }

    /**
     * Expose the active managed route as one ordinary DSH model group.
     *
     * Show the active route as one TokensAPI group. The Host resolves each
     * selection to the native provider or visual bridge; saved legacy routes
     * remain available without exposing duplicate implementation groups.
     */
    /**
     * Show the Host catalog as one list.
     *
     * DSH draws one titled section per registered provider and cannot hide a
     * provider, so the TokensAPI route, its vision wrapper and the DeepSeek
     * account each get a section. This keeps only the group the active route
     * selects through, under one name. It only removes and renames: every model
     * shown is one the Host itself advertises, so a pick can never name a model
     * the Host would refuse as unavailable.
     *
     * @param snapshot - the directory state as the Host published it.
     * @param mainProvider - provider of the managed main model.
     * @returns the groups and failures to display.
     */
    function managedDisplayCatalog(snapshot, mainProvider) {
      var groups = Array.isArray(snapshot?.groups) ? snapshot.groups : []
      var failures = Array.isArray(snapshot?.failures) ? snapshot.failures : []
      var tokensIds = ['tokensapi', 'modlens-tokensapi']
      var fallbackIds = ['modlens-tokens-fallback']
      var preferred = fallbackIds.includes(mainProvider) ? fallbackIds : tokensIds
      var chosen =
        groups.find((group) => group?.id === mainProvider && preferred.includes(group.id)) ||
        groups.find((group) => preferred.includes(group?.id))
      // Nothing of ours is loaded yet: show the Host catalog unchanged rather
      // than an empty menu.
      if (!chosen) return { groups: groups, failures: failures }
      var name = fallbackIds.includes(chosen.id) ? managerLabels().fallbackRoute : 'TokensAPI'
      // The direct and vision routes carry the same models; showing them under
      // one fixed id keeps React from rebuilding the list when the route flips.
      var shownId = displayProviderOf(chosen.id)
      var models = (Array.isArray(chosen.models) ? chosen.models : []).map((entry) => {
        var label = typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : entry?.id
        return { ...entry, name: String(label ?? '').replace(/\s*\(modlens vision\)\s*$/i, '') }
      })
      return {
        groups: [{ ...chosen, id: shownId, name: name, models: models }],
        failures: failures.filter((entry) => entry?.id === chosen.id).map((entry) => ({ ...entry, id: shownId })),
      }
    }

    /**
     * The provider id the composer shows for a Host provider. Both TokensAPI
     * routes appear as one list, so both map to one id.
     * @param provider - Host provider id.
     * @returns the id shown in the composer.
     */
    function displayProviderOf(provider) {
      return provider === 'tokensapi' || provider === 'modlens-tokensapi' ? 'tokensapi' : provider
    }

    function sameSelection(left, right) {
      if (!left || !right) return left === right
      return (
        left.provider === right.provider && left.model === right.model && left.reasoningEffort === right.reasoningEffort
      )
    }

    function sameDisplayCatalog(left, right) {
      if (left.length !== right.length) return false
      return left.every((group, index) => {
        var other = right[index]
        if (group?.id !== other?.id || group?.name !== other?.name) return false
        var models = Array.isArray(group?.models) ? group.models : []
        var otherModels = Array.isArray(other?.models) ? other.models : []
        return (
          models.length === otherModels.length &&
          models.every((model, i) => model?.id === otherModels[i]?.id && model?.name === otherModels[i]?.name)
        )
      })
    }

    /**
     * Apply the managed main model to the currently open ordinary session.
     *
     * The Host setting changed by /tokens/model-manager is the default for new
     * sessions. Existing sessions retain their own durable selection, so the
     * composer must submit session.selectModel through its shared directory as
     * well or it keeps displaying and using the previous model.
     */
    // directory.select is wrapped below so a user choice can be persisted to
    // the model-manager route.  Internal activation must bypass that write or
    // startup/session navigation would POST the same selection repeatedly.
    var managedSelectionGuards = new WeakMap()
    // The composer store shows a presentation (one list, no loading flashes);
    // decisions here must read what the Host actually published instead.
    var managedHostViews = new WeakMap()
    function hostViewOf(directory) {
      var read = managedHostViews.get(directory)
      var view = typeof read === 'function' ? read() : undefined
      return view ?? directory?.store?.getSnapshot?.()
    }
    async function selectDirectory(directory, selection, internal) {
      if (internal === true) {
        var depth = managedSelectionGuards.get(directory) || 0
        managedSelectionGuards.set(directory, depth + 1)
        try {
          return await directory.select(selection)
        } finally {
          if (depth > 0) managedSelectionGuards.set(directory, depth)
          else managedSelectionGuards.delete(directory)
        }
      }
      return directory.select(selection)
    }

    // The Session's own model choice, `null` when it has none, or `undefined`
    // while that is not yet known. DSH 0.2 fills the directory's `current` with
    // the catalog default, so only the durable projection's `next` tells a
    // chosen model apart; DSH 0.1 keeps reading `current` as before.
    function sessionOwnSelection(sessions, directory) {
      var projected = directory?.projected
      if (sessions?.list?.getSnapshot?.()?.current || typeof projected?.getSnapshot !== 'function') {
        return directory.store?.getSnapshot?.()?.current ?? null
      }
      var view = projected.getSnapshot()
      return view === undefined ? undefined : (view?.next ?? null)
    }

    async function synchronizeCurrentSessionModel(
      sessions,
      modelDirectories,
      mainModel,
      mainProvider,
      retry,
      respectExisting,
      targetSessionId,
      outcome,
    ) {
      if (typeof mainModel !== 'string' || mainModel.trim() === '') return false
      var provider =
        mainProvider === 'tokensapi' ||
        mainProvider === 'modlens-tokens-fallback' ||
        mainProvider === 'modlens-tokensapi'
          ? mainProvider
          : 'modlens-tokensapi'
      var model = mainModel.trim()
      var sessionId = targetSessionId || sessions?.list?.getSnapshot?.()?.current
      if (!sessionId || typeof modelDirectories?.directoryFor !== 'function') return false
      // Addressed subagent sessions intentionally do not expose model selection.
      if (typeof sessions?.subagentAddress === 'function' && sessions.subagentAddress(sessionId)) {
        return false
      }
      var attempts = Number.isInteger(retry?.attempts) && retry.attempts > 0 ? retry.attempts : 20
      var delayMs = Number.isFinite(retry?.delayMs) && retry.delayMs >= 0 ? retry.delayMs : 100
      var directory = null
      var directoryError = null
      // The session id becomes current slightly before its client scope and
      // ModelDirectory are guaranteed to exist. Entering a conversation must
      // therefore wait for that directory instead of giving up on the first
      // notification and leaving the composer on “Select model”.
      for (var attempt = 0; attempt < attempts; attempt += 1) {
        try {
          var candidate = modelDirectories.directoryFor(sessionId)
          if (typeof candidate?.select === 'function') {
            directory = candidate
            directoryError = null
            break
          }
        } catch (error) {
          directoryError = error
        }
        if (attempt + 1 < attempts && delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs))
        }
      }
      if (!directory) {
        if (directoryError) throw managerError('directory')
        return false
      }
      // The Host keeps a durable selection per session. During startup and
      // session navigation, preserve any existing manual or restored choice;
      // the managed model is only the default for sessions without a choice.
      if (respectExisting === true) {
        var existingSelection = sessionOwnSelection(sessions, directory)
        for (attempt = 0; existingSelection === undefined && attempt + 1 < attempts; attempt += 1) {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
          existingSelection = sessionOwnSelection(sessions, directory)
        }
        // A Session whose history never loaded may still hold a choice.
        if (existingSelection === undefined) return false
        if (existingSelection && typeof existingSelection.model === 'string' && existingSelection.model !== '') {
          // Tells the caller this Session made its own choice, a verdict that
          // stays true; a missing directory or unloaded history does not.
          if (outcome && typeof outcome === 'object') outcome.ownSelection = true
          return false
        }
      }
      var selectionVisible = () => {
        var snapshot = hostViewOf(directory)
        if (!snapshot || snapshot.current?.provider !== provider || snapshot.current?.model !== model) return false
        return (
          Array.isArray(snapshot.groups) &&
          snapshot.groups.some(
            (group) =>
              group?.id === provider &&
              Array.isArray(group.models) &&
              group.models.some((entry) => entry?.id === model),
          )
        )
      }
      if (typeof directory.load === 'function') {
        var available = false
        var loadError = null
        for (attempt = 0; attempt < attempts; attempt += 1) {
          try {
            var loaded = await directory.load()
            // With the presentation installed, the store shows one merged list;
            // ask what the Host itself published. Otherwise load() answers it.
            var groups = managedHostViews.has(directory)
              ? hostViewOf(directory)?.groups
              : Array.isArray(loaded?.groups)
                ? loaded.groups
                : directory.store?.getSnapshot?.()?.groups
            available =
              Array.isArray(groups) &&
              groups.some(
                (group) =>
                  group?.id === provider &&
                  Array.isArray(group.models) &&
                  group.models.some((entry) => entry?.id === model),
              )
            loadError = null
          } catch (error) {
            loadError = error
          }
          if (available) break
          if (attempt + 1 < attempts && delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs))
          }
        }
        if (!available) {
          if (loadError) throw managerError('refresh')
          throw managerError('missingModel', { provider, model })
        }
      }
      await selectDirectory(directory, { provider: provider, model: model }, true)
      // A concurrent catalog refresh can suppress select()'s local store echo
      // even though the Host accepted it. One Host reload is enough to make
      // the default selection visible in the composer's shared directory.
      if (
        typeof directory.store?.getSnapshot === 'function' &&
        typeof directory.load === 'function' &&
        !selectionVisible()
      ) {
        await directory.load()
      }
      return true
    }

    /**
     * Mount the replaced-model toast in the Host's frame-wide overlay seat.
     * Hosts without that seat or without the Toast primitive keep the
     * settings-page notice only.
     */
    function mountModelNoticeToast(scope) {
      try {
        var Toast = require('@deepseek-ai/dsh-client-ui-primitives')?.Toast
        if (typeof Toast !== 'function' || typeof scope.slots?.inject !== 'function') return
        var Component = ModelNoticeToast(require('react'), Toast)
        scope.slots.inject('shell.overlay', function* () {
          yield scope.slots.register(
            { name: 'shell.overlay', id: 'tokens-model-offline-notice', inject: () => ({}) },
            Component,
          )
        })
      } catch (error) {
        console.error(`[tokens-model-manager] model notice toast skipped: ${error}`)
      }
    }

    function registerManagerSection(ctx) {
      if (typeof ctx.inject !== 'function') return
      ctx.inject(['slots', 'sessions', 'modelDirectories'], (scope) => {
        var react = require('react')
        // The 「模型」 page must not depend on the start-up status answering in
        // time: a Host still busy starting (DSH 0.2.3 can hold its event loop
        // well past the 25 s request limit) used to leave the page missing
        // until the next reload. The page is registered at once and fills in
        // when the start-up lands; until then it says so and offers a retry,
        // and the start-up keeps retrying on its own.
        var bootstrap = createStartupBootstrap(() =>
          managerFetch('/tokens/model-manager', { cache: 'no-store' })
            .then((response) => response.json().then((body) => ({ response, body })))
            .then(({ response, body }) => {
              if (!response.ok || body?.provider !== 'TokensAPI') throw responseError(body)
              // Wiring the session hooks is not retried: a second pass would
              // hook the resolver twice. A failure here is a defect, so the
              // page reports it instead of looping.
              try {
                return startManager(body)
              } catch (error) {
                console.error(`[tokens-model-manager] settings section skipped: ${error}`)
                return null
              }
            }),
        )
        var startManager = (body) => {
          var initialSelection = activeSelectionFromStatus(body)
          var desiredMainModel = initialSelection.model
          var desiredMainProvider = initialSelection.provider
          var desiredSelectionEnabled = body.authenticated === true
          var lastActivationKey = ''
          // Sessions found holding their own model, per desired model (T0137).
          // Startup and navigation activations only ever apply the saved model
          // to a Session without one, so once a Session is known to have its
          // own choice there is nothing left to decide for that desired model.
          // Without this, every Session-list notice re-read the Session's
          // choice, and on DSH 0.2.3 those reads notify the list again: the
          // renderer spun on microtasks and the window froze.
          var ownSelectionKeys = new Set()
          // One startup/navigation activation per Session and desired model at
          // a time; notices that arrive meanwhile share it.
          var pendingActivations = new Map()
          var managedSelections = new WeakMap()
          var displayRefreshers = new Set()
          var refreshDisplays = () => {
            for (var refresh of displayRefreshers) refresh()
          }
          var projectionStops = []
          // DSH 0.1 reports the selected Session as the list's `current`. DSH 0.2
          // removed it; the composer instead asks the resolver for the Session
          // it renders, which the directoryFor hook below records.
          var composerSessionId = null
          var currentSessionId = () => scope.sessions?.list?.getSnapshot?.()?.current || composerSessionId
          var noteComposerSession = (sessionId) => {
            if (!sessionId || sessionId === composerSessionId) return
            if (typeof scope.sessions?.subagentAddress === 'function' && scope.sessions.subagentAddress(sessionId))
              return
            composerSessionId = sessionId
            // DSH 0.1 already activates on Session list changes.
            if (scope.sessions?.list?.getSnapshot?.()?.current) return
            Promise.resolve()
              .then(() => activateDesiredSelection(true))
              .catch((error) => {
                console.error(`[tokens-model-manager] session model activation skipped: ${error}`)
              })
          }
          // The settings section reports catalog refreshes through this callback.
          // The Host owns the catalog the composer renders, so there is nothing
          // left to mirror here; the contract stays so the section keeps working.
          var synchronizeModelCatalog = () => {}
          var ensureManagedCatalogProjection = (directory) => {
            var store = directory?.store
            if (
              !store ||
              typeof store.getSnapshot !== 'function' ||
              typeof store.update !== 'function' ||
              typeof store.subscribe !== 'function'
            ) {
              return
            }
            if (managedSelections.has(directory)) return
            var originalSelect = directory.select
            var providerFamily = (provider) => {
              if (provider === 'tokensapi' || provider === 'modlens-tokensapi') return 'tokensapi'
              if (provider === 'tokens-fallback' || provider === 'modlens-tokens-fallback') return 'fallback'
              return ''
            }
            var notifySettingsSelectionChanged = () => {
              if (typeof document?.dispatchEvent !== 'function') return
              try {
                var event = typeof Event === 'function' ? new Event('tokens-model-manager-selection-changed') : null
                if (event) document.dispatchEvent(event)
              } catch {
                // A test host or older browser may not expose Event. The
                // durable server state is still correct in that case.
              }
            }
            var selectFromConversation = async (selection) => {
              if ((managedSelectionGuards.get(directory) || 0) > 0) {
                return originalSelect.call(directory, selection)
              }
              var selectedProvider = typeof selection?.provider === 'string' ? selection.provider : ''
              var selectedModel = typeof selection?.model === 'string' ? selection.model.trim() : ''
              var expectedFamily = providerFamily(desiredMainProvider)
              if (!selectedModel || providerFamily(selectedProvider) !== expectedFamily) {
                return originalSelect.call(directory, selection)
              }
              if (selectedModel === desiredMainModel && selectedProvider === desiredMainProvider) {
                return originalSelect.call(directory, selection)
              }
              var previousSelection = hostViewOf(directory)?.current
              // Settle on the Host's own result, at the Host's own timing: the
              // composer closes its menu only once select() resolves with
              // `{ ok: true }`, so anything awaited here keeps the menu open.
              // Saving to /tokens/model-manager waits for TokensAPI to list its
              // models and for the route write, which is far too long to hold
              // the menu for; it runs after the Host has settled instead.
              var result = await selectDirectory(directory, selection, true)
              if (result?.ok === false) return result
              saveMainSelection({ ...selection, provider: selectedProvider, model: selectedModel }, previousSelection)
              return result
            }
            // Persist a user's pick outside the composer's select() call. The
            // Host has already accepted it, so a failure here puts the composer
            // back the way a failed background route switch does.
            var saveMainSelection = async (selection, previousSelection) => {
              // Hold the display on the pick while the catalog reloads under it.
              optimisticSelection = selection
              applyDisplay()
              try {
                var response = await managerFetch('/tokens/model-manager', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    action: 'selectMainModel',
                    provider: selection.provider,
                    model: selection.model,
                  }),
                })
                var body = await response.json().catch(() => ({}))
                if (!response.ok) throw responseError(body, 'save')
                var active = activeSelectionFromStatus(body)
                if (!active.model || !active.provider) throw managerError('invalidSelection')
                desiredMainModel = active.model
                desiredMainProvider = active.provider
                synchronizeModelCatalog(body.models)
                // The Host route now speaks this model's protocol. Reload so the
                // composer reads the switched route, and select again when the
                // server answered with a different route or model than the pick.
                if (typeof directory.load === 'function') await directory.load()
                if (active.model !== selection.model || active.provider !== selection.provider) {
                  await selectDirectory(
                    directory,
                    { ...selection, provider: active.provider, model: active.model },
                    true,
                  )
                }
                optimisticSelection = null
                refreshDisplays()
                notifySettingsSelectionChanged()
                followRouteSwitch(active.model, previousSelection)
              } catch (error) {
                console.error(`[tokens-model-manager] saving ${selection.model} failed: ${error?.message || error}`)
                if (
                  previousSelection &&
                  typeof previousSelection.model === 'string' &&
                  previousSelection.model &&
                  typeof previousSelection.provider === 'string' &&
                  previousSelection.provider
                ) {
                  await selectDirectory(directory, previousSelection, true).catch(() => {})
                } else if (typeof directory.load === 'function') {
                  await directory.load().catch(() => {})
                }
                optimisticSelection = null
                applyDisplay()
                notifySettingsSelectionChanged()
              }
            }
            // On DSH 0.2 the route write finishes after select() has resolved.
            // When it fails, the Host rolls back and model calls report why;
            // the composer must not keep showing the model that was undone.
            var followRouteSwitch = (model, previous) => {
              managerFetch('/tokens/model-manager', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ action: 'awaitMainModel' }),
              })
                .then((response) => response.json())
                .then(async (body) => {
                  var failure = body?.failure
                  if (!failure || failure.model !== model) return
                  console.error(`[tokens-model-manager] switching to ${model} failed: ${failure.message}`)
                  var status = await managerFetch('/tokens/model-manager', { cache: 'no-store' }).then((response) =>
                    response.json(),
                  )
                  var restored = activeSelectionFromStatus(status)
                  if (restored.model && restored.provider) {
                    desiredMainModel = restored.model
                    desiredMainProvider = restored.provider
                  }
                  if (
                    previous &&
                    typeof previous.model === 'string' &&
                    previous.model &&
                    typeof previous.provider === 'string' &&
                    previous.provider
                  ) {
                    await selectDirectory(directory, previous, true)
                  }
                  refreshDisplays()
                  notifySettingsSelectionChanged()
                })
                .catch(() => {
                  // An older Host has no awaitMainModel action; nothing to follow.
                })
            }
            directory.select = selectFromConversation
            managedSelections.set(directory, originalSelect)
            projectionStops.push(() => {
              if (directory.select === selectFromConversation) directory.select = originalSelect
              managedSelections.delete(directory)
            })
            // The composer store carries a presentation of the Host state:
            // - one list under a fixed id, so a native/vision route flip does
            //   not rebuild it;
            // - the Host's own catalog refreshes (loading) and in-flight
            //   selections (pending) are not shown, so nothing spins or
            //   blinks; a refreshed catalog replaces the list only when its
            //   content changed, and an unchanged one reuses the same arrays.
            // The Host state itself stays readable through hostViewOf().
            var applying = false
            var optimisticSelection = null
            var host = { groups: null, failures: null, current: null }
            var shown = null
            var applyDisplay = () => {
              if (applying) return
              var snapshot = store.getSnapshot()
              // Anything that is not our own last presentation came from the Host.
              if (!shown || snapshot.groups !== shown.groups) host.groups = snapshot.groups
              if (!shown || snapshot.failures !== shown.failures) host.failures = snapshot.failures
              if (!shown || snapshot.current !== shown.current) host.current = snapshot.current
              var hostBusy = snapshot.status === 'loading' || snapshot.status === 'idle'
              var groups = shown?.groups
              var failures = shown?.failures
              if (!shown || !hostBusy) {
                var next = managedDisplayCatalog(host, desiredMainProvider)
                var nextGroups = Array.isArray(next.groups) ? next.groups : []
                var nextFailures = Array.isArray(next.failures) ? next.failures : []
                groups = shown && sameDisplayCatalog(shown.groups, nextGroups) ? shown.groups : nextGroups
                failures = shown && sameDisplayCatalog(shown.failures, nextFailures) ? shown.failures : nextFailures
              }
              var wanted = optimisticSelection ?? snapshot.pending ?? host.current ?? shown?.current ?? null
              var current = wanted ? { ...wanted, provider: displayProviderOf(wanted.provider) } : null
              if (shown?.current && sameSelection(shown.current, current)) current = shown.current
              var hasList = Array.isArray(groups) && groups.length > 0
              var status = snapshot.status === 'error' || !hasList ? snapshot.status : 'ready'
              if (
                snapshot.groups === groups &&
                snapshot.failures === failures &&
                snapshot.current === current &&
                snapshot.status === status &&
                snapshot.pending == null
              ) {
                shown = { groups, failures, current }
                return
              }
              applying = true
              try {
                store.update((state) => {
                  state.groups = groups
                  state.failures = failures
                  state.current = current
                  state.status = status
                  state.pending = null
                })
                var after = store.getSnapshot()
                shown = { groups: after.groups, failures: after.failures, current: after.current }
              } finally {
                applying = false
              }
            }
            managedHostViews.set(directory, () => {
              var projected = directory.projected?.getSnapshot?.()
              return {
                groups: host.groups,
                failures: host.failures,
                current: projected?.next ?? host.current,
              }
            })
            projectionStops.push(() => managedHostViews.delete(directory))
            var stopDisplay = store.subscribe.call(store, applyDisplay)
            if (typeof stopDisplay === 'function') projectionStops.push(stopDisplay)
            displayRefreshers.add(applyDisplay)
            projectionStops.push(() => displayRefreshers.delete(applyDisplay))
            applyDisplay()
            // The composer resolves a directory once per Session but subscribes
            // to its store on every render, so a subscription marks the Session
            // on screen, including one reopened from the inject cache.
            if (directory.sessionId) {
              var baseSubscribe = store.subscribe
              var observedSubscribe = function (listener) {
                noteComposerSession(directory.sessionId)
                return baseSubscribe.call(this, listener)
              }
              store.subscribe = observedSubscribe
              projectionStops.push(() => {
                if (store.subscribe === observedSubscribe) store.subscribe = baseSubscribe
              })
            }
          }
          var activateDesiredSelection = (respectExisting) => {
            if (!desiredSelectionEnabled) return Promise.resolve(false)
            var sessionId = currentSessionId()
            if (!sessionId) return Promise.resolve(false)
            var activationKey = `${sessionId}\u0000${desiredMainProvider}\u0000${desiredMainModel}`
            var respecting = respectExisting === true
            if (respecting) {
              if (ownSelectionKeys.has(activationKey)) return Promise.resolve(false)
              var pending = pendingActivations.get(activationKey)
              if (pending) return pending
            }
            var selectionAlreadyVisible = false
            try {
              var directory = scope.modelDirectories?.directoryFor?.(sessionId)
              ensureManagedCatalogProjection(directory)
              var snapshot = directory ? hostViewOf(directory) : undefined
              var provider =
                desiredMainProvider === 'tokensapi' ||
                desiredMainProvider === 'modlens-tokens-fallback' ||
                desiredMainProvider === 'modlens-tokensapi'
                  ? desiredMainProvider
                  : 'modlens-tokensapi'
              selectionAlreadyVisible =
                snapshot?.current?.provider === provider &&
                snapshot?.current?.model === desiredMainModel &&
                Array.isArray(snapshot?.groups) &&
                snapshot.groups.some(
                  (group) =>
                    group?.id === provider &&
                    Array.isArray(group.models) &&
                    group.models.some((model) => model?.id === desiredMainModel),
                )
            } catch {
              selectionAlreadyVisible = false
            }
            if (activationKey === lastActivationKey && selectionAlreadyVisible) return Promise.resolve(false)
            lastActivationKey = activationKey
            var outcome = { ownSelection: false }
            var activation = Promise.resolve(
              synchronizeCurrentSessionModel(
                scope.sessions,
                scope.modelDirectories,
                desiredMainModel,
                desiredMainProvider,
                undefined,
                respecting,
                sessionId,
                outcome,
              ),
            )
              .then((activated) => {
                if (outcome.ownSelection) ownSelectionKeys.add(activationKey)
                try {
                  ensureManagedCatalogProjection(scope.modelDirectories?.directoryFor?.(sessionId))
                } catch {
                  // The session may have closed while the Host selection was
                  // settling. Its next activation installs the projection.
                }
                if (!activated && lastActivationKey === activationKey) lastActivationKey = ''
                return activated
              })
              .catch((error) => {
                if (lastActivationKey === activationKey) lastActivationKey = ''
                throw error
              })
            if (!respecting) return activation
            var shared = activation.finally(() => {
              if (pendingActivations.get(activationKey) === shared) pendingActivations.delete(activationKey)
            })
            pendingActivations.set(activationKey, shared)
            return shared
          }
          var synchronizeMainSelection = (mainModel, mainProvider) => {
            desiredMainModel = mainModel
            desiredMainProvider = mainProvider
            desiredSelectionEnabled = true
            lastActivationKey = ''
            ownSelectionKeys.clear()
            return activateDesiredSelection()
          }
          var Section = ModelManagerSection(react, synchronizeMainSelection, synchronizeModelCatalog)
          // Project every directory as the resolver hands it out, and treat the
          // Session the composer asks for as current. defineProperty lands on the
          // service instance itself; assigning through the Cordis proxy would
          // only reach a per-call shadow.
          var resolver = scope.modelDirectories
          if (resolver && typeof resolver.directoryFor === 'function') {
            var baseDirectoryFor = resolver.directoryFor
            var ownDirectoryFor = Object.getOwnPropertyDescriptor(resolver, 'directoryFor')
            var managedDirectoryFor = function (sessionId) {
              var directory = baseDirectoryFor.call(this, sessionId)
              try {
                ensureManagedCatalogProjection(directory)
              } catch {
                // A directory without a projectable store renders unchanged.
              }
              noteComposerSession(sessionId)
              return directory
            }
            Object.defineProperty(resolver, 'directoryFor', {
              value: managedDirectoryFor,
              configurable: true,
              writable: true,
            })
            projectionStops.push(() => {
              if (Object.getOwnPropertyDescriptor(resolver, 'directoryFor')?.value !== managedDirectoryFor) return
              if (ownDirectoryFor) Object.defineProperty(resolver, 'directoryFor', ownDirectoryFor)
              else delete resolver.directoryFor
            })
            // Composers rendered before this plugin loaded resolved their
            // directories unhooked; project those now. The store update makes
            // the composer re-render and subscribe, which marks its Session.
            try {
              for (var liveDirectory of resolver.live?.directories?.values ?? []) {
                ensureManagedCatalogProjection(liveDirectory)
              }
            } catch {
              // Older resolvers keep no enumerable live directories.
            }
          }
          // Existing sessions retain their own model selection across Host
          // restarts. Only apply the centrally saved model when a session has
          // no manual or restored selection of its own.
          if (body.authenticated === true) {
            Promise.resolve(activateDesiredSelection(true)).catch((error) => {
              console.error(`[tokens-model-manager] saved session model activation skipped: ${error}`)
            })
          }
          var stopSessionSelectionSync = null
          if (typeof scope.sessions?.list?.subscribe === 'function') {
            stopSessionSelectionSync = scope.sessions.list.subscribe(() => {
              Promise.resolve(activateDesiredSelection(true)).catch((error) => {
                console.error(`[tokens-model-manager] session model activation skipped: ${error}`)
              })
            })
          }
          // Release the resolver hook and the store projections even when the
          // Session list exposes no subscription, or disabling the plugin would
          // leave directoryFor and the projected stores patched for good.
          if (typeof ctx.effect === 'function') {
            ctx.effect(
              () => () => {
                if (stopSessionSelectionSync) stopSessionSelectionSync()
                for (var stopProjection of projectionStops.splice(0)) stopProjection()
              },
              'tokens-model-manager: synchronize selected session model',
            )
          }
          // Mount the settings entry before refreshing the primary catalog,
          // so a stalled primary cannot keep fallback settings inaccessible.
          // The same refresh checks a configured fallback route's catalogue
          // once per run, so it also runs while that route is the active one.
          var primaryUnloaded = body.channel !== 'official' && body.modelsAvailable === false
          var fallbackUnchecked = body.official?.configured === true && body.official?.modelsChecked === false
          if (body.authenticated === true && (primaryUnloaded || fallbackUnchecked)) {
            managerFetch('/tokens/model-manager?refresh=1', { cache: 'no-store' })
              .then((response) => response.json().then((refreshed) => ({ response, refreshed })))
              .then(({ response, refreshed }) => {
                if (!response.ok || refreshed?.provider !== 'TokensAPI') return
                synchronizeModelCatalog(refreshed.models)
                // The refresh replaced a model the catalogue dropped: move
                // sessions that follow the default onto the replacement.
                var refreshedSelection = activeSelectionFromStatus(refreshed)
                if (
                  refreshed.authenticated === true &&
                  refreshedSelection.model &&
                  (refreshedSelection.model !== desiredMainModel || refreshedSelection.provider !== desiredMainProvider)
                ) {
                  return synchronizeMainSelection(refreshedSelection.model, refreshedSelection.provider)
                }
              })
              .catch((error) => {
                console.error(`[tokens-model-manager] catalog refresh after start-up skipped: ${error}`)
              })
          }
          mountModelNoticeToast(scope)
          return Section
        }
        var SectionGate = ModelManagerSectionGate(react, bootstrap)
        scope.slots.inject('settings.section', function* () {
          yield scope.slots.register(
            {
              name: 'settings.section',
              id: 'models',
              order: 10,
              label: () => managerLabels().nav,
              inject: () => ({}),
            },
            SectionGate,
          )
        })
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => bootstrap.dispose(), 'tokens-model-manager: settings start-up')
        }
        bootstrap.start()
      })
    }

    /**
     * Run a start-up step until it succeeds, with a growing delay between
     * attempts, and let a page watch it (loading / error / ready).
     * @param attempt - returns a promise of the ready value.
     * @param delays - waits in ms after the 1st, 2nd, ... failure; the last repeats.
     */
    function createStartupBootstrap(attempt, delays = [2_000, 5_000, 10_000, 30_000]) {
      var state = { status: 'loading', error: null, value: null }
      var listeners = new Set()
      var timer = null
      var running = false
      var disposed = false
      var failures = 0
      var publish = (next) => {
        state = next
        for (var listener of [...listeners]) listener()
      }
      var start = () => {
        if (disposed || running || state.status === 'ready') return
        clearTimeout(timer)
        timer = null
        running = true
        if (state.status !== 'loading') publish({ status: 'loading', error: null, value: null })
        var pending
        try {
          pending = Promise.resolve(attempt())
        } catch (error) {
          pending = Promise.reject(error)
        }
        pending.then(
          (value) => {
            running = false
            if (!disposed) publish({ status: 'ready', error: null, value })
          },
          (error) => {
            running = false
            if (disposed) return
            var delay = delays[Math.min(failures, delays.length - 1)]
            failures += 1
            console.warn(
              `[tokens-model-manager] settings start-up status failed, retrying in ${Math.round(delay / 1000)} s: ${error}`,
            )
            publish({ status: 'error', error, value: null })
            timer = setTimeout(start, delay)
          },
        )
      }
      return {
        start,
        snapshot: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        dispose() {
          disposed = true
          clearTimeout(timer)
          listeners.clear()
        },
      }
    }

    /**
     * The 「模型」 settings page while the start-up status is pending: the
     * real page once it lands, a loading line before, and the error with a
     * retry button when it failed. Opening the page retries a failed start-up
     * at once instead of waiting for the next scheduled attempt.
     */
    function ModelManagerSectionGate(react, bootstrap) {
      var h = react.createElement
      return function TokensModelManagerGate() {
        var bump = react.useState(0)[1]
        react.useEffect(() => {
          var stop = bootstrap.subscribe(() => bump((count) => count + 1))
          if (bootstrap.snapshot().status === 'error') bootstrap.start()
          return stop
        }, [])
        var snapshot = bootstrap.snapshot()
        if (snapshot.status === 'ready' && snapshot.value) return h(snapshot.value)
        var t = managerLabels()
        var loading = snapshot.status === 'loading'
        var message = loading
          ? t.sectionLoading
          : snapshot.status === 'error'
            ? String(snapshot.error?.message || snapshot.error)
            : managerError('request').message
        return h(
          'div',
          { style: { maxWidth: 760, padding: '8px 0 32px' } },
          h('h2', { style: { margin: '0 0 8px' } }, t.title),
          h('p', { style: { margin: '0 0 20px', color: 'var(--dsw-alias-label-secondary, #666)' } }, t.intro),
          h(
            'div',
            {
              role: loading ? 'status' : 'alert',
              style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 13 },
            },
            h(
              'span',
              {
                style: {
                  color: loading ? 'var(--dsw-alias-label-secondary, #666)' : 'var(--dsw-alias-state-error-primary)',
                },
              },
              message,
            ),
            snapshot.status === 'error'
              ? h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => bootstrap.start(),
                    style: {
                      padding: '6px 14px',
                      border: '1px solid var(--dsw-alias-border-l2, #ddd)',
                      borderRadius: 8,
                      background: 'transparent',
                      color: 'inherit',
                      font: 'inherit',
                      cursor: 'pointer',
                    },
                  },
                  t.sectionRetry,
                )
              : null,
          ),
        )
      }
    }

    function apply(ctx) {
      var disposeGate = registerAccessGate()
      var disposeModelMenuStyle = installModelMenuStyle()
      // The branded Models section owns endpoint, key, chat model, and vision
      // model now. Do not also mount the legacy ModLens engine card under
      // Plugins: it duplicates the same product settings and its route is
      // intentionally disabled by the TokensAPI bundle.
      registerManagerSection(ctx)
      document.addEventListener('paste', onPaste, true)
      document.addEventListener('focusin', onFocusIn, true)
      document.addEventListener('click', onModelSelectClick, true)
      // cordis effect: unregister on plugin disposal (HMR, profile reload).
      if (typeof ctx.effect === 'function') {
        ctx.effect(
          () => () => {
            modelMenuDrillEpoch += 1
            document.removeEventListener('paste', onPaste, true)
            document.removeEventListener('focusin', onFocusIn, true)
            document.removeEventListener('click', onModelSelectClick, true)
            disposeModelMenuStyle()
            disposeGate()
          },
          'modlens: paste-to-path listener',
        )
      }
    }

    exports.apply = apply
    // Exposed for the repo's tests only; not part of the plugin contract.
    exports.__card = {
      nextDraft: nextDraft,
      savePayload: savePayload,
      secretFieldProps: secretFieldProps,
      ConfigCard: ConfigCard,
    }
    exports.__manager = {
      managerError,
      responseError,
      ModelManagerSection,
      createManagerRequests,
      registerAccessGate: registerAccessGate,
      registerManagerSection: registerManagerSection,
      visionCandidates: visionCandidates,
      selectedModelVisionMode: selectedModelVisionMode,
      selectedModelVisionSource: selectedModelVisionSource,
      selectedModelProtocol: selectedModelProtocol,
      modelRouteDescription: modelRouteDescription,
      routeControlState: routeControlState,
      activeSelectionFromStatus: activeSelectionFromStatus,
      synchronizeCurrentSessionModel: synchronizeCurrentSessionModel,
      singleModelMenuItem: singleModelMenuItem,
      onModelSelectClick: onModelSelectClick,
      installModelMenuStyle: installModelMenuStyle,
      modelMenuStyle: MODEL_MENU_STYLE,
      managerFetch: managerFetch,
      modelNoticeOf: modelNoticeOf,
      modelNoticeLines: modelNoticeLines,
      managerLabels: managerLabels,
      modelNoticeFeed: modelNoticeFeed,
      mountModelNoticeToast: mountModelNoticeToast,
    }
    // Settings integration is optional, so its services are acquired through
    // registerManagerSection instead of making the whole browser plugin wait.
    exports.inject = []
    return module.exports
  },
})
