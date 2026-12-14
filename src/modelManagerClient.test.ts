import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');

describe('bounded model settings operations', () => {
    afterEach(() => vi.useRealTimers());
    function scope(fetchMock: unknown) {
        let definition: { factory: CallableFunction } | undefined;
        new Function('window', 'fetch', SOURCE)(
            {
                __ModuleLoader__: {
                    load: (value: { factory: CallableFunction }) => {
                        definition = value;
                    },
                },
            },
            fetchMock,
        );
        return definition?.factory(() => ({})).__manager.createManagerRequests();
    }
    it('ends waiting for a stalled body and can retry without changing saved configuration', async () => {
        vi.useFakeTimers();
        const saved = { key: 'saved-key', model: 'saved-model' };
        let pending = true;
        let signal: AbortSignal | undefined;
        const requests = scope(async (_url: string, options: RequestInit) => {
            signal = options.signal as AbortSignal;
            return {
                ok: true,
                json: () =>
                    pending ? new Promise(() => {}) : Promise.resolve({ models: ['new'] }),
            };
        });
        const start = vi.fn(),
            success = vi.fn(),
            error = vi.fn(),
            finish = vi.fn();
        const job = requests.run('/tokens/model-manager', {}, { start, success, error, finish });
        expect(start).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(25_001);
        await job;
        expect(error.mock.calls[0][0]).toMatchObject({ code: 'timeout' });
        expect(finish).toHaveBeenCalledOnce();
        expect(success).not.toHaveBeenCalled();
        expect(signal?.aborted).toBe(true);
        expect(saved).toEqual({ key: 'saved-key', model: 'saved-model' });
        pending = false;
        await requests.run('/tokens/model-manager', {}, { success });
        expect(success).toHaveBeenCalledWith({ models: ['new'] }, expect.any(Function));
        expect(vi.getTimerCount()).toBe(0);
    });
    it('ignores a superseded response and a response after disposal', async () => {
        let resolveFirst: (value: unknown) => void = () => {};
        const requests = scope(
            vi
                .fn()
                .mockImplementationOnce(
                    () =>
                        new Promise((resolve) => {
                            resolveFirst = resolve;
                        }),
                )
                .mockResolvedValue({ ok: true, json: async () => ({ model: 'new' }) }),
        );
        const old = vi.fn(),
            current = vi.fn();
        const first = requests.run('/tokens/model-manager', {}, { success: old });
        await Promise.resolve();
        await requests.run('/tokens/model-manager', {}, { success: current });
        resolveFirst({ ok: true, json: async () => ({ model: 'old' }) });
        await first;
        expect(old).not.toHaveBeenCalled();
        expect(current).toHaveBeenCalledOnce();
        const last = requests.run('/tokens/model-manager', {}, { success: old });
        requests.dispose();
        await last;
        expect(old).not.toHaveBeenCalled();
    });
    for (const kind of ['http', 'json', 'headers']) {
        it(`restores controls after ${kind} failure`, async () => {
            vi.useFakeTimers();
            const requests = scope(async () => {
                if (kind === 'headers') return new Promise(() => {});
                return {
                    ok: kind !== 'http',
                    json: async () => {
                        if (kind === 'json') throw new SyntaxError('invalid response');
                        return { error: '备用线路服务暂时不可用，请重试' };
                    },
                };
            });
            const success = vi.fn(),
                error = vi.fn(),
                finish = vi.fn();
            const job = requests.run('/tokens/model-manager', {}, { success, error, finish });
            await vi.advanceTimersByTimeAsync(25_001);
            await job;
            expect(success).not.toHaveBeenCalled();
            expect(error).toHaveBeenCalledOnce();
            expect(finish).toHaveBeenCalledOnce();
            expect(requests.active).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
        });
    }
});

describe('fallback settings component clicks', () => {
    afterEach(() => vi.useRealTimers());
    it('shows immediate progress, ignores double clicks, preserves saved values on failure, and retries', async () => {
        vi.useFakeTimers();
        type Element = {
            type: string;
            props: Record<string, CallableFunction | string | boolean>;
            children: unknown[];
        };
        let loaded: { factory: CallableFunction } | undefined;
        let fail = true;
        const fetchMock = vi.fn(async () => ({
            ok: true,
            json: () =>
                fail ? new Promise(() => {}) : Promise.resolve({ models: [{ id: 'new-chat' }] }),
        }));
        new Function('window', 'document', 'fetch', SOURCE)(
            {
                __ModuleLoader__: {
                    load: (value: { factory: CallableFunction }) => {
                        loaded = value;
                    },
                },
            },
            { documentElement: { lang: 'zh' } },
            fetchMock,
        );
        const saved = {
            authenticated: true,
            channel: 'tokensapi',
            mainModel: 'deepseek-v4-flash',
            official: {
                configured: true,
                baseURL: 'https://backup.example/v1',
                mainModel: 'saved-chat',
            },
        };
        const states: unknown[] = [
            saved,
            '',
            '',
            'https://backup.example/v1',
            'saved-chat',
            [{ id: 'saved-chat' }],
            '',
            'deepseek-v4-flash',
            'openai-completions',
            '',
            '',
            false,
            false,
            true,
        ];
        let cursor = 0;
        const react = {
            useState(initial: unknown) {
                const index = cursor++;
                if (!(index in states))
                    states[index] = typeof initial === 'function' ? initial() : initial;
                return [
                    states[index],
                    (value: unknown) => {
                        states[index] = value;
                    },
                ];
            },
            useCallback: (fn: unknown) => fn,
            useEffect: () => {},
            createElement: (
                type: string,
                props: Element['props'],
                ...children: unknown[]
            ): Element => ({ type, props, children }),
        };
        const section = loaded
            ?.factory(() => ({}))
            .__manager.ModelManagerSection(react, async () => {});
        const render = () => {
            cursor = 0;
            return section();
        };
        const find = (node: unknown, text: string): Element | undefined => {
            if (!node || typeof node !== 'object') return undefined;
            if (Array.isArray(node)) {
                for (const child of node) {
                    const match = find(child, text);
                    if (match) return match;
                }
                return undefined;
            }
            const element = node as Element;
            if (element.type === 'button' && element.children.includes(text)) return element;
            return find(element.children, text);
        };
        const click = find(render(), '获取模型')?.props.onClick as CallableFunction;
        expect(click).toBeTypeOf('function');
        const job = click();
        click();
        expect(find(render(), '正在获取模型…')?.props.disabled).toBe(true);
        await vi.advanceTimersByTimeAsync(25_001);
        await job;
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(states[16]).toContain('超时');
        expect(states[0]).toBe(saved);
        expect(states[4]).toBe('saved-chat');
        expect(find(render(), '获取模型')?.props.disabled).toBe(false);
        fail = false;
        const retry = find(render(), '获取模型');
        if (!retry) throw new Error('missing retry button');
        await (retry.props.onClick as CallableFunction)();
        expect(states[4]).toBe('new-chat');
        expect(states[0]).toBe(saved);
    });
});

class FakeElement {
    id = '';
    lang = '';
    tagName: string;
    type = '';
    name = '';
    value = '';
    textContent = '';
    disabled = false;
    autocomplete = '';
    spellcheck = false;
    parent: FakeElement | null = null;
    children: FakeElement[] = [];
    style: Record<string, string> & { cssText: string } = { cssText: '' };
    listeners = new Map<string, Array<(event: { preventDefault: () => void }) => void>>();

    constructor(tagName: string) {
        this.tagName = tagName.toUpperCase();
    }

    appendChild(child: FakeElement) {
        child.parent = this;
        this.children.push(child);
        return child;
    }

    replaceChildren(...children: FakeElement[]) {
        this.children = [];
        for (const child of children) this.appendChild(child);
    }

    remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter((child) => child !== this);
        this.parent = null;
    }

    setAttribute() {}

    addEventListener(type: string, listener: (event: { preventDefault: () => void }) => void) {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
    }

    focus() {}

    dispatch(type: string) {
        for (const listener of this.listeners.get(type) ?? []) listener({ preventDefault() {} });
    }

    find(predicate: (element: FakeElement) => boolean): FakeElement | undefined {
        if (predicate(this)) return this;
        for (const child of this.children) {
            const match = child.find(predicate);
            if (match) return match;
        }
        return undefined;
    }
}

type ResponseSpec = { status: number; body: Record<string, unknown> } | Error;

function gateHarness(responses: ResponseSpec[], locale = 'en-US') {
    const html = new FakeElement('html');
    html.lang = locale;
    const body = new FakeElement('body');
    html.appendChild(body);
    const calls: Array<{ url: string; init?: { method?: string; body?: string } }> = [];
    const fetchStub = async (url: string, init?: { method?: string; body?: string }) => {
        calls.push({ url, init });
        const next = responses.shift();
        if (next instanceof Error) throw next;
        if (!next) throw new Error('missing response fixture');
        return {
            ok: next.status >= 200 && next.status < 300,
            status: next.status,
            json: async () => next.body,
        };
    };
    const documentStub = {
        body,
        documentElement: html,
        createElement: (tag: string) => new FakeElement(tag),
        getElementById: (id: string) => html.find((element) => element.id === id),
    };
    let loaded:
        | {
              factory: (require: (id: string) => unknown) => {
                  __manager: { registerAccessGate: () => () => void };
              };
          }
        | undefined;
    const windowStub = {
        __ModuleLoader__: {
            load: (definition: typeof loaded) => {
                loaded = definition;
            },
        },
    };
    const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
    run(windowStub, documentStub, fetchStub, class {});
    if (!loaded) throw new Error('client module was not registered');
    const manager = loaded.factory(() => ({})).__manager;
    manager.registerAccessGate();
    return {
        body,
        calls,
        settle: async () => {
            for (let index = 0; index < 12; index++) await Promise.resolve();
        },
    };
}

describe('Desktop startup API-key gate', () => {
    it('removes the full-screen gate only when startup status is authenticated', async () => {
        const harness = gateHarness([{ status: 200, body: { authenticated: true } }]);
        expect(
            harness.body.find((element) => element.id === 'tokens-model-manager-gate'),
        ).toBeTruthy();
        await harness.settle();
        expect(
            harness.body.find((element) => element.id === 'tokens-model-manager-gate'),
        ).toBeUndefined();
    });

    it('stays locked when no verified key exists', async () => {
        const harness = gateHarness([
            { status: 200, body: { configured: false, authenticated: false } },
        ]);
        await harness.settle();
        expect(
            harness.body.find((element) => element.id === 'tokens-model-manager-gate'),
        ).toBeTruthy();
        expect(harness.body.find((element) => element.tagName === 'FORM')).toBeTruthy();
    });

    it('masks the key by default and lets the user show and hide only the current input', async () => {
        const harness = gateHarness([
            { status: 200, body: { configured: true, authenticated: false } },
        ]);
        await harness.settle();
        const input = harness.body.find((element) => element.id === 'tokens-model-manager-key');
        const reveal = harness.body.find(
            (element) => element.tagName === 'BUTTON' && /Show|显示/.test(element.textContent),
        );
        if (!input || !reveal) throw new Error('masked key controls did not render');
        expect(input.type).toBe('password');
        expect(input.value).toBe('');
        reveal.dispatch('click');
        expect(input.type).toBe('text');
        expect(reveal.textContent).toMatch(/Hide|隐藏/);
        reveal.dispatch('click');
        expect(input.type).toBe('password');
    });

    it('submits the key once and unlocks after backend verification succeeds', async () => {
        const harness = gateHarness([
            { status: 200, body: { configured: false, authenticated: false } },
            { status: 200, body: { configured: true, authenticated: true } },
        ]);
        await harness.settle();
        const input = harness.body.find((element) => element.id === 'tokens-model-manager-key');
        const form = harness.body.find((element) => element.tagName === 'FORM');
        if (!input || !form) throw new Error('gate form did not render');
        input.value = 'tk-user-secret';
        form.dispatch('submit');
        await harness.settle();
        expect(harness.calls[1]?.url).toBe('/tokens/model-manager');
        expect(JSON.parse(harness.calls[1]?.init?.body ?? '{}')).toEqual({
            apiKey: 'tk-user-secret',
        });
        expect(
            harness.body.find((element) => element.id === 'tokens-model-manager-gate'),
        ).toBeUndefined();
    });

    it('keeps the gate visible when verification rejects the key', async () => {
        for (const [locale, message] of [
            ['en-US', 'The API key was rejected. Check the key and retry.'],
            ['zh-CN', 'API Key 被拒绝，请检查后重试。'],
        ]) {
            const harness = gateHarness(
                [
                    { status: 200, body: { configured: false, authenticated: false } },
                    { status: 401, body: { code: 'invalid_key', error: 'API Key 无效' } },
                ],
                locale,
            );
            await harness.settle();
            const input = harness.body.find((element) => element.id === 'tokens-model-manager-key');
            const form = harness.body.find((element) => element.tagName === 'FORM');
            if (!input || !form) throw new Error('gate form did not render');
            input.value = 'bad-key';
            form.dispatch('submit');
            await harness.settle();
            expect(
                harness.body.find((element) => element.id === 'tokens-model-manager-gate'),
            ).toBeTruthy();
            expect(harness.body.find((element) => element.textContent === message)).toBeTruthy();
        }
    });

    it('fails closed when the status endpoint is unreachable', async () => {
        const harness = gateHarness([new Error('offline')]);
        await harness.settle();
        expect(
            harness.body.find((element) => element.id === 'tokens-model-manager-gate'),
        ).toBeTruthy();
        expect(harness.body.find((element) => element.tagName === 'FORM')).toBeTruthy();
    });
});

describe('Desktop model-manager settings section', () => {
    it('renders searchable model pickers and a protocol selector populated by the backend', () => {
        expect(SOURCE).toContain('modelRow(');
        expect(SOURCE).toContain('modelRow(t.vision');
        expect(SOURCE).toContain('maxHeight: 260');
        expect(SOURCE).toContain('placeholder: t.searchModels');
        const pickerSource = SOURCE.slice(
            SOURCE.indexOf('var modelRow'),
            SOURCE.indexOf('{ style: { maxWidth: 760', SOURCE.indexOf('var modelRow')),
        );
        expect(pickerSource).not.toContain("'select'");
        expect(SOURCE).toContain('body: JSON.stringify({');
        expect(SOURCE).toContain('baseURL: baseURL');
        expect(SOURCE).toContain('mainModel: mainModel');
        expect(SOURCE).toContain('api: protocol');
        expect(SOURCE).toContain('visionModel: visionModel');
        expect(SOURCE).toContain(
            "visionMode: selectedVisionSource === 'default' ? visionHandling : draftVisionMode",
        );
        expect(SOURCE).toContain("var basePair = react.useState('')");
        expect(SOURCE).toContain("var protocolPair = react.useState('')");
        expect(SOURCE).toContain("role: 'radiogroup'");
        expect(SOURCE).toContain('selectedModelProtocol(state, value)');
        expect(SOURCE).toContain("protocol: '请求协议'");
        expect(SOURCE).toContain("type: 'url'");
        expect(SOURCE).toContain('endpointRow()');
        expect(SOURCE).toContain("baseURL.trim() !== (state?.baseURL || '')");
        const saveModelsSource = SOURCE.slice(
            SOURCE.indexOf('var saveModels'),
            SOURCE.indexOf('var fetchStoredKey'),
        );
        const managerSectionStart = SOURCE.indexOf('function ModelManagerSection');
        const settingsLoadStart = SOURCE.indexOf(
            'var load = react.useCallback',
            managerSectionStart,
        );
        const settingsLoadSource = SOURCE.slice(
            settingsLoadStart,
            SOURCE.indexOf('react.useEffect', settingsLoadStart),
        );
        expect(settingsLoadSource).toContain('var selection = activeSelectionFromStatus(body)');
        expect(saveModelsSource).toContain('var selection = activeSelectionFromStatus(body)');
        expect(saveModelsSource.indexOf('statePair[1](body)')).toBeLessThan(
            saveModelsSource.indexOf('activeSelectionFromStatus(body)'),
        );
        expect(SOURCE).toContain('t.sessionSwitchFailed');
        expect(SOURCE).toContain("draftVisionMode === 'bridge'");
        expect(SOURCE).toContain('selectedModelVisionMode(state, mainModel)');
        expect(SOURCE).toContain('t.nativeVision');
        expect(SOURCE).toContain('t.bridgeVision');
        expect(SOURCE).toContain('t.directVision');
        expect(SOURCE).toContain("officialEntry: '备用线路'");
        expect(SOURCE).toContain("tokensEntry: 'TokensAPI 配置'");
        expect(SOURCE).toContain("currentRoute: '当前线路'");
        expect(SOURCE).toContain('var officialPanel = officialPanelOpen');
        expect(SOURCE).toContain('routeStatusCard()');
        expect(SOURCE).toContain('body: JSON.stringify(payload)');
        expect(SOURCE).toContain("action: 'discoverFallback'");
        expect(SOURCE).toContain("action: 'configureFallback'");
        expect(SOURCE).toContain("performFallback({ action: 'switchTokensAPI' }");
        expect(SOURCE).toContain('baseURL: fallbackBaseURL');
        expect(SOURCE).toContain('mainModel: fallbackModel');
        expect(SOURCE).toContain('var fallbackModelsPair = react.useState([])');
        expect(SOURCE).toContain('fallbackModelsPair[1](models)');
        expect(SOURCE).toContain('fallbackModels.length > 0');
        expect(SOURCE).toContain('t.officialFetchModels');
        expect(SOURCE).toContain('t.officialModelsHint');
        expect(SOURCE).not.toContain('state.official?.models || []');
    });

    it('clears a stale fallback catalog when its endpoint or key changes', () => {
        const clearStart = SOURCE.indexOf('var clearFallbackModels');
        const discoverStart = SOURCE.indexOf('var discoverFallbackModels');
        const clearSource = SOURCE.slice(clearStart, discoverStart);
        const fallbackPanelStart = SOURCE.indexOf('endpointRow(fallbackBaseURL');
        const fallbackPanelSource = SOURCE.slice(
            fallbackPanelStart,
            SOURCE.indexOf("type: 'submit'", fallbackPanelStart),
        );

        expect(clearSource).toContain('fallbackModelsPair[1]([])');
        expect(clearSource).toContain("fallbackModelPair[1]('')");
        expect(fallbackPanelSource).toContain('fallbackBasePair[1](value)');
        expect(fallbackPanelSource.match(/clearFallbackModels\(\)/g)).toHaveLength(2);
    });

    it('requires an authenticated model discovery result before fallback saving is enabled', () => {
        const discoverStart = SOURCE.indexOf('var discoverFallbackModels');
        const switchStart = SOURCE.indexOf('var switchOfficial');
        const discoverSource = SOURCE.slice(discoverStart, switchStart);
        const switchSource = SOURCE.slice(
            switchStart,
            SOURCE.indexOf('var switchTokens', switchStart),
        );

        expect(discoverSource).toContain("action: 'discoverFallback'");
        expect(discoverSource).toContain('apiKey: officialApiKey');
        expect(discoverSource).toContain('fallbackModelsPair[1](models)');
        expect(discoverSource).toContain('fallbackModelPair[1](models[0].id)');
        expect(switchSource).toContain(
            '!fallbackModels.some((model) => model.id === fallbackModel)',
        );
    });

    it('follows the draft main-model selection and describes the route with the models actually used', () => {
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      __manager: {
                          selectedModelVisionMode: (
                              state: Record<string, unknown>,
                              mainModel: string,
                          ) => string;
                          selectedModelVisionSource: (
                              state: Record<string, unknown>,
                              mainModel: string,
                          ) => string;
                          modelRouteDescription: (
                              labels: Record<string, string>,
                              visionMode: string,
                              mainModel: string,
                              visionModel: string,
                          ) => string;
                      };
                  };
              }
            | undefined;
        const windowStub = {
            __ModuleLoader__: {
                load: (definition: typeof loaded) => {
                    loaded = definition;
                },
            },
        };
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(windowStub, {}, () => undefined, class {});
        if (!loaded) throw new Error('client module was not registered');
        const manager = loaded.factory(() => ({})).__manager;
        const state = {
            mainModel: 'deepseek-v4-flash',
            visionMode: 'bridge',
            models: [
                { id: 'deepseek-v4-flash', visionMode: 'bridge' },
                { id: 'gpt-5.5', visionMode: 'native' },
                { id: 'kimi-k3', visionMode: 'native' },
                { id: 'direct-text-model', visionMode: 'direct' },
            ],
        };

        expect(manager.selectedModelVisionMode(state, 'gpt-5.5')).toBe('native');
        expect(manager.selectedModelVisionMode(state, 'kimi-k3')).toBe('native');
        expect(manager.selectedModelVisionMode(state, 'deepseek-v4-flash')).toBe('bridge');
        expect(manager.selectedModelVisionMode(state, 'direct-text-model')).toBe('direct');
        expect(manager.selectedModelVisionMode(state, 'new-unclassified-model')).toBe('unknown');
        expect(manager.selectedModelVisionSource(state, 'new-unclassified-model')).toBe('unknown');

        const labels = {
            nativeVision: '对话和图片均由 {mainModel} 原生处理。',
            bridgeVision: '对话由 {mainModel} 处理，图片由 {visionModel} 读取后交给主模型。',
            directVision: '对话由 {mainModel} 处理，当前不能处理图片。',
            unknownVision: '{mainModel} 没有声明图片能力，请先选择图片处理方式再保存。',
        };
        expect(manager.modelRouteDescription(labels, 'native', 'gpt-5.5', 'unused')).toBe(
            '对话和图片均由 gpt-5.5 原生处理。',
        );
        expect(
            manager.modelRouteDescription(labels, 'bridge', 'deepseek-v4-flash', 'qwen3.6-35b-a3b'),
        ).toBe('对话由 deepseek-v4-flash 处理，图片由 qwen3.6-35b-a3b 读取后交给主模型。');
        expect(manager.modelRouteDescription(labels, 'unknown', 'future-model', 'unused')).toBe(
            'future-model 没有声明图片能力，请先选择图片处理方式再保存。',
        );
    });

    it('reveals and copies a saved key only after an explicit user action', () => {
        expect(SOURCE).toContain("type: keyVisible ? 'text' : secretFieldProps().type");
        expect(SOURCE).toContain('keyVisible ? t.hide : t.show');
        expect(SOURCE).toContain('placeholder: state?.configured ? t.maskedKey : t.key');
        expect(SOURCE).toContain("body: JSON.stringify({ action: 'revealApiKey' })");
        expect(SOURCE).toContain('navigator.clipboard.writeText(value)');
        expect(SOURCE).toContain("postManager({ action: 'revealOfficialApiKey' })");
        expect(SOURCE).toContain("type: officialKeyVisible ? 'text' : secretFieldProps().type");
        expect(SOURCE).toContain(
            'placeholder: state.official?.configured ? t.maskedKey : t.officialKey',
        );
        expect(SOURCE).not.toContain('state.apiKey');
        expect(SOURCE).not.toContain('返回浏览器');
    });

    it('puts discovery below the fallback key and the only route action below model settings', () => {
        const panelStart = SOURCE.lastIndexOf('officialPanel && state');
        const panelSource = SOURCE.slice(
            panelStart,
            SOURCE.indexOf('    /**\n     * Present one', panelStart),
        );

        expect(panelSource).toContain('order: 1');
        expect(panelSource).toContain('order: 2');
        const endpointCardStart = panelSource.indexOf('endpointRow(fallbackBaseURL');
        const keyCardStart = panelSource.indexOf("h('strong', null, t.officialKey)");
        const endpointCardSource = panelSource.slice(endpointCardStart, keyCardStart);
        const keyCardSource = panelSource.slice(keyCardStart);

        expect(keyCardSource).toContain('onClick: discoverFallbackModels');
        expect(keyCardSource.indexOf('placeholder: state.official?.configured')).toBeLessThan(
            keyCardSource.indexOf('onClick: discoverFallbackModels'),
        );
        expect(endpointCardSource).toContain('fallbackRouteAction()');
        expect(panelSource).not.toContain("type: 'submit'");
        expect(SOURCE).toContain(
            'var performFallbackRouteAction = returnToTokens ? switchTokens : switchOfficial',
        );
        expect(SOURCE).toContain(
            "var showReturnAction = !officialPanel && routeControl.action === 'switchTokensAPI'",
        );
        expect(SOURCE).toContain("cursor: actionDisabled ? 'not-allowed' : 'pointer'");
        expect(SOURCE).toContain("cursor: busy ? 'wait' : 'pointer'");
        expect(SOURCE).toContain("color: '#fff'");
        expect(SOURCE).toContain("cursor: saveModelsDisabled ? 'not-allowed' : 'pointer'");
        expect(SOURCE).toContain("draftVisionMode === 'unknown'");
        expect(SOURCE).toContain(
            "busy || !apiKey.trim() || (state && state.writable === false) ? 'not-allowed' : 'pointer'",
        );
    });

    it('uses the active fallback selection without overwriting the parked TokensAPI model', () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const activeSelection = loaded.factory(() => ({})).__manager.activeSelectionFromStatus as (
            status: Record<string, unknown>,
        ) => {
            model: string;
            provider: string;
        };
        expect(
            activeSelection({
                channel: 'official',
                mainModel: 'gpt-5.5',
                activeMainModel: 'deepseek-chat',
                mainProvider: 'modlens-tokens-fallback',
            }),
        ).toEqual({ model: 'deepseek-chat', provider: 'modlens-tokens-fallback' });
    });

    it('offers the vision picker the plugin order with the saved vision model on top (T0064)', () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const candidates = loaded.factory(() => ({})).__manager.visionCandidates as (
            state: Record<string, unknown>,
        ) => Array<{ id: string }>;
        // state.models arrives from the plugin already ordered, main model first.
        const models = ['deepseek-v3.2', 'claude-opus-5-5', 'qwen3.8-flash-next', 'kimi-k3'].map(
            (id) => ({ id }),
        );
        const ids = (state: Record<string, unknown>) => candidates(state).map((model) => model.id);
        expect(ids({ models, visionModel: 'qwen3.8-flash-next' })).toEqual([
            'qwen3.8-flash-next',
            'deepseek-v3.2',
            'claude-opus-5-5',
            'kimi-k3',
        ]);
        // Unlisted or already first: the plugin order unchanged.
        expect(ids({ models, visionModel: 'gone' })).toEqual(models.map((model) => model.id));
        expect(ids({ models, visionModel: 'deepseek-v3.2' })).toEqual(
            models.map((model) => model.id),
        );
        expect(ids({})).toEqual([]);
    });

    it('separates route-page navigation from the explicit route switch action', () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const control = loaded.factory(() => ({})).__manager.routeControlState as (
            channel: string,
            officialPanel: boolean,
        ) => {
            activeChannel: string;
            pageChannel: string;
            pageActive: boolean;
            action: string;
        };

        expect(control('tokensapi', false)).toEqual({
            activeChannel: 'tokensapi',
            pageChannel: 'tokensapi',
            pageActive: true,
            action: '',
        });
        expect(control('official', false)).toEqual({
            activeChannel: 'official',
            pageChannel: 'tokensapi',
            pageActive: false,
            action: 'switchTokensAPI',
        });
        expect(control('tokensapi', true)).toEqual({
            activeChannel: 'tokensapi',
            pageChannel: 'official',
            pageActive: false,
            action: 'switchOfficial',
        });
        expect(control('official', true)).toEqual({
            activeChannel: 'official',
            pageChannel: 'official',
            pageActive: true,
            action: '',
        });
    });

    it('skips the upstream model root only when it has no reasoning choice', () => {
        let loaded:
            | {
                  factory: (require: () => unknown) => {
                      __manager: {
                          onModelSelectClick: (event: {
                              target: { closest: () => unknown };
                          }) => void;
                      };
                  };
              }
            | undefined;
        let rootItems: Array<{ click: () => void }> = [];
        let reasoningItems: unknown[] = [];
        const menu = {
            querySelectorAll: (selector: string) =>
                selector === '[role="menuitemradio"]' ? reasoningItems : rootItems,
        };
        const documentStub = {
            getElementById: (id: string) => (id === 'model-menu' ? menu : null),
        };
        const frames: Array<() => void> = [];
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            {
                __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) },
                requestAnimationFrame: (callback: () => void) => {
                    frames.push(callback);
                    return frames.length;
                },
            },
            documentStub,
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const manager = loaded.factory(() => ({})).__manager;
        const attributes: Record<string, string> = {
            'aria-label': '选择模型，当前 deepseek-v4-flash',
            'aria-expanded': 'true',
            'aria-controls': 'model-menu',
        };
        const trigger = { getAttribute: (name: string) => attributes[name] ?? null };
        const target = { closest: () => trigger };
        const flushFrames = () => {
            while (frames.length > 0) frames.shift()?.();
        };

        let clicks = 0;
        rootItems = [{ click: () => (clicks += 1) }];
        manager.onModelSelectClick({ target });
        flushFrames();
        expect(clicks).toBe(1);

        rootItems = [{ click: () => (clicks += 1) }, { click: () => (clicks += 1) }];
        manager.onModelSelectClick({ target });
        flushFrames();
        expect(clicks).toBe(1);

        rootItems = [{ click: () => (clicks += 1) }];
        reasoningItems = [{}];
        manager.onModelSelectClick({ target });
        flushFrames();
        expect(clicks).toBe(1);
    });

    it('keeps the sticky provider heading opaque over the scrolling model list', () => {
        let loaded:
            | {
                  factory: (require: () => unknown) => {
                      __manager: {
                          installModelMenuStyle: () => () => void;
                          modelMenuStyle: string;
                      };
                  };
              }
            | undefined;
        let previousRemoved = false;
        let styleRemoved = false;
        const style = {
            id: '',
            textContent: '',
            remove: () => {
                styleRemoved = true;
            },
        };
        let appended: typeof style | undefined;
        const documentStub = {
            head: {
                appendChild: (element: typeof style) => {
                    appended = element;
                },
            },
            getElementById: () => ({
                remove: () => {
                    previousRemoved = true;
                },
            }),
            createElement: () => style,
        };
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            documentStub,
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const manager = loaded.factory(() => ({})).__manager;
        const dispose = manager.installModelMenuStyle();

        expect(previousRemoved).toBe(true);
        expect(appended).toBe(style);
        expect(style.id).toBe('tokens-model-manager-menu-style');
        expect(manager.modelMenuStyle).toContain('[aria-label="模型与推理等级"]');
        expect(manager.modelMenuStyle).toContain('[aria-label="Model and reasoning effort"]');
        expect(manager.modelMenuStyle).toContain('Canvas 94%');

        dispose();
        expect(styleRemoved).toBe(true);
    });

    it('does not mount the redundant legacy vision-engine plugin card', () => {
        expect(SOURCE).not.toContain('registerCard(ctx)');
    });

    it('reapplies the saved model to the current image-bearing session on client startup', async () => {
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      __manager: {
                          registerManagerSection: (ctx: Record<string, unknown>) => void;
                      };
                  };
              }
            | undefined;
        const windowStub = {
            __ModuleLoader__: {
                load: (definition: typeof loaded) => {
                    loaded = definition;
                },
            },
        };
        const fetchStub = async () => ({
            ok: true,
            json: async () => ({
                provider: 'TokensAPI',
                authenticated: true,
                mainModel: 'claude-opus-5',
                mainProvider: 'modlens-tokensapi',
            }),
        });
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(windowStub, {}, fetchStub, class {});
        if (!loaded) throw new Error('client module was not registered');
        const selected: Array<{ provider: string; model: string }> = [];
        let currentSession = 'session-with-images';
        let sessionListener: (() => void) | undefined;
        const directoryStates = new Map<
            string,
            {
                current: { provider: string; model: string } | null;
                groups: Array<{ id: string; models: Array<{ id: string }> }>;
            }
        >();

        loaded
            .factory(() => ({}))
            .__manager.registerManagerSection({
                inject: (_services: string[], callback: (scope: Record<string, unknown>) => void) =>
                    callback({
                        sessions: {
                            list: {
                                getSnapshot: () => ({ current: currentSession }),
                                subscribe: (listener: () => void) => {
                                    sessionListener = listener;
                                    return () => undefined;
                                },
                            },
                            subagentAddress: () => undefined,
                        },
                        modelDirectories: {
                            directoryFor: (sessionId: string) => {
                                let state = directoryStates.get(sessionId);
                                if (!state) {
                                    state = { current: null, groups: [] };
                                    directoryStates.set(sessionId, state);
                                }
                                return {
                                    store: { getSnapshot: () => state },
                                    load: async () => {
                                        state.groups = [
                                            {
                                                id: 'modlens-tokensapi',
                                                models: [{ id: 'claude-opus-5' }],
                                            },
                                        ];
                                        return state;
                                    },
                                    select: async (selection: {
                                        provider: string;
                                        model: string;
                                    }) => {
                                        selected.push(selection);
                                        state.current = selection;
                                    },
                                };
                            },
                        },
                        slots: { inject: () => undefined },
                    }),
            });
        for (let index = 0; index < 20; index++) await Promise.resolve();
        currentSession = 'second-image-session';
        sessionListener?.();
        for (let index = 0; index < 20; index++) await Promise.resolve();
        // Ordinary list updates for the same visible selection are deduped.
        sessionListener?.();
        for (let index = 0; index < 20; index++) await Promise.resolve();
        // Re-entering/resetting that same session clears the directory store;
        // the same activation key must no longer suppress the default reload.
        const second = directoryStates.get(currentSession);
        if (!second) throw new Error('second session directory was not created');
        second.current = null;
        second.groups = [];
        sessionListener?.();
        for (let index = 0; index < 20; index++) await Promise.resolve();

        expect(selected).toEqual([
            { provider: 'modlens-tokensapi', model: 'claude-opus-5' },
            { provider: 'modlens-tokensapi', model: 'claude-opus-5' },
            { provider: 'modlens-tokensapi', model: 'claude-opus-5' },
        ]);
    });

    it('still refreshes the catalog in the background and applies the saved model', async () => {
        let loaded:
            | {
                  factory: (require: () => unknown) => {
                      __manager: { registerManagerSection: (ctx: Record<string, unknown>) => void };
                  };
              }
            | undefined;
        const initialModels = [
            {
                id: 'deepseek-v4-flash-vision-exp',
                name: 'deepseek-v4-flash-vision-exp',
                protocols: [{ id: 'openai-completions' }],
                visionMode: 'native',
            },
            {
                id: 'gemma-4-27b-a4b',
                name: 'gemma-4-27b-a4b',
                protocols: [{ id: 'openai-completions' }],
                visionMode: 'bridge',
            },
        ];
        const refreshedModels = [
            ...initialModels,
            {
                id: 'claude-opus-5',
                name: 'claude-opus-5',
                protocols: [{ id: 'anthropic-messages' }],
                visionMode: 'native',
            },
            {
                id: 'gpt-6-astra',
                name: 'gpt-6-astra',
                protocols: [{ id: 'openai-responses' }],
                visionMode: 'native',
            },
        ];
        const calls: string[] = [];
        const fetchStub = async (url: string) => {
            calls.push(url);
            const refreshed = url.includes('refresh=1');
            return {
                ok: true,
                json: async () => ({
                    provider: 'TokensAPI',
                    authenticated: true,
                    channel: 'tokensapi',
                    mainModel: 'deepseek-v4-flash-vision-exp',
                    activeMainModel: 'deepseek-v4-flash-vision-exp',
                    mainProvider: 'tokensapi',
                    modelsAvailable: refreshed,
                    models: refreshed ? refreshedModels : initialModels,
                }),
            };
        };
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            fetchStub,
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');

        const state = {
            current: null as null | { provider: string; model: string },
            groups: [
                {
                    id: 'tokensapi',
                    name: 'TokensAPI',
                    models: initialModels.map(({ id, name }) => ({ id, name })),
                },
            ],
            failures: [],
        };
        const listeners = new Set<() => void>();
        const store = {
            getSnapshot: () => state,
            subscribe: (listener: () => void) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
            update: (mutator: (draft: typeof state) => void) => {
                mutator(state);
                for (const listener of [...listeners]) listener();
            },
        };
        const directory = {
            store,
            load: async () => state,
            select: async (selection: { provider: string; model: string }) => {
                state.current = selection;
            },
        };

        loaded
            .factory(() => ({}))
            .__manager.registerManagerSection({
                inject: (_services: string[], callback: (scope: Record<string, unknown>) => void) =>
                    callback({
                        sessions: {
                            list: {
                                getSnapshot: () => ({ current: 'session-startup-refresh' }),
                                subscribe: () => () => undefined,
                            },
                            subagentAddress: () => undefined,
                        },
                        modelDirectories: { directoryFor: () => directory },
                        slots: { inject: () => undefined },
                    }),
            });
        for (let index = 0; index < 50; index++) await Promise.resolve();

        expect(calls).toContain('/tokens/model-manager?refresh=1');
        expect(state.current).toEqual({
            provider: 'tokensapi',
            model: 'deepseek-v4-flash-vision-exp',
        });
        // The Host owns the catalog now: the background refresh updates what the
        // Host advertises, and the plugin passes it through without rewriting it.
        expect(state.groups).toEqual([
            {
                id: 'tokensapi',
                name: 'TokensAPI',
                models: initialModels.map(({ id, name }) => ({ id, name })),
            },
        ]);
    });

    it('projects and selects through the composer directory when the Session list has no current (DSH 0.2)', async () => {
        let loaded:
            | {
                  factory: (require: () => unknown) => {
                      __manager: { registerManagerSection: (ctx: Record<string, unknown>) => void };
                  };
              }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            async () => ({
                ok: true,
                json: async () => ({
                    provider: 'TokensAPI',
                    authenticated: true,
                    mainModel: 'deepseek-v4-flash',
                    mainProvider: 'modlens-tokensapi',
                    models: [
                        {
                            id: 'deepseek-v4-flash',
                            name: 'deepseek-v4-flash',
                            protocols: ['openai'],
                            visionMode: 'bridge',
                        },
                        {
                            id: 'gpt-6.1-sol',
                            name: 'gpt-6.1-sol',
                            protocols: ['openai'],
                            visionMode: 'native',
                        },
                    ],
                }),
            }),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');

        const rawGroups = [
            {
                id: 'deepseek-official',
                name: 'DeepSeek',
                models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }],
            },
            {
                id: 'modlens-tokensapi',
                name: 'TokensAPI (modlens vision)',
                models: [{ id: 'deepseek-v4-flash', name: 'deepseek-v4-flash (modlens vision)' }],
            },
            { id: 'tokensapi', name: 'TokensAPI', models: [{ id: 'kimi-k3', name: 'kimi-k3' }] },
        ];
        type Selection = { provider: string; model: string };
        // DSH 0.2 shows the catalog default as `current` before a Session chooses;
        // only the durable projection's `next` records a Session's own choice.
        const hostDefault: Selection = { provider: 'deepseek-official', model: 'deepseek-v4-pro' };
        const createDirectory = (sessionId: string, next: Selection | null) => {
            const state = {
                current: next ?? hostDefault,
                groups: rawGroups.map((group) => ({ ...group, models: [...group.models] })),
                failures: [] as unknown[],
            };
            const listeners = new Set<() => void>();
            return {
                sessionId,
                state,
                projected: {
                    getSnapshot: () => ({ lastUsed: next, next }),
                    subscribe: () => () => undefined,
                },
                store: {
                    getSnapshot: () => state,
                    subscribe: (listener: () => void) => {
                        listeners.add(listener);
                        return () => listeners.delete(listener);
                    },
                    update: (mutator: (draft: typeof state) => void) => {
                        mutator(state);
                        for (const listener of [...listeners]) listener();
                    },
                },
                load: async () => ({ groups: rawGroups, failures: [] }),
                select: async (selection: Selection) => {
                    state.current = selection;
                    next = selection;
                },
            };
        };
        const directories = new Map([
            ['session-early', createDirectory('session-early', null)],
            ['session-blank', createDirectory('session-blank', null)],
            [
                'session-restored',
                createDirectory('session-restored', { provider: 'tokensapi', model: 'kimi-k3' }),
            ],
        ]);
        // DSH 0.2 resolves directories through a prototype method on the service.
        class Resolver {
            live = { directories: { values: new Set<ReturnType<typeof createDirectory>>() } };
            directoryFor(sessionId: string) {
                const directory = directories.get(sessionId);
                if (!directory) throw new Error(`unknown Session ${sessionId}`);
                this.live.directories.values.add(directory);
                return directory;
            }
        }
        const resolver = new Resolver();
        const settle = async () => {
            for (let index = 0; index < 30; index++) await Promise.resolve();
        };
        const managed = { provider: 'modlens-tokensapi', model: 'deepseek-v4-flash' };
        // This composer rendered before the plugin loaded.
        const early = resolver.directoryFor('session-early');

        loaded
            .factory(() => ({}))
            .__manager.registerManagerSection({
                inject: (_services: string[], callback: (scope: Record<string, unknown>) => void) =>
                    callback({
                        sessions: {
                            list: {
                                getSnapshot: () => ({ ids: [...directories.keys()], byId: {} }),
                                subscribe: () => () => undefined,
                            },
                            subagentAddress: () => undefined,
                        },
                        modelDirectories: resolver,
                        slots: { inject: () => undefined },
                    }),
            });
        await settle();
        // One list: the DeepSeek group and the duplicate vision route are hidden,
        // and only models the Host advertises on the active route are shown.
        expect(early.state.groups.map((group) => group.name)).toEqual(['TokensAPI']);
        expect(early.state.groups[0].models.map((model) => model.id)).toEqual([
            'deepseek-v4-flash',
        ]);
        expect(early.state.groups[0].models[0].name).toBe('deepseek-v4-flash');
        // No Session is known to be on screen yet, so nothing was selected.
        expect(early.state.current).toEqual(hostDefault);

        // Its next render re-subscribes, marking the Session as the visible one.
        early.store.subscribe(() => undefined);
        await settle();
        expect(early.state.current).toEqual(managed);

        // A new Session's composer resolves its directory and gets the managed model.
        const blank = resolver.directoryFor('session-blank');
        await settle();
        expect(blank.state.current).toEqual(managed);

        // A Session with its own choice keeps it.
        const restored = resolver.directoryFor('session-restored');
        await settle();
        expect(restored.state.current).toEqual({ provider: 'tokensapi', model: 'kimi-k3' });
    });

    // T0141 adds the router model `auto`: undeclared, so it reads images on the
    // direct tokensapi route while the default model sits on the bridge route.
    for (const own of [
        { label: 'qwen3.8-flash-next', provider: 'modlens-tokensapi', model: 'qwen3.8-flash-next' },
        { label: 'auto (T0141)', provider: 'tokensapi', model: 'auto' },
    ])
        it(`settles a Session with its own model once, however often the Session list notifies (T0137): ${own.label}`, async () => {
            let loaded:
                | {
                      factory: (require: () => unknown) => {
                          __manager: {
                              registerManagerSection: (ctx: Record<string, unknown>) => void;
                          };
                      };
                  }
                | undefined;
            const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
            run(
                {
                    __ModuleLoader__: {
                        load: (definition: typeof loaded) => (loaded = definition),
                    },
                },
                {},
                async () => ({
                    ok: true,
                    json: async () => ({
                        provider: 'TokensAPI',
                        authenticated: true,
                        mainModel: 'deepseek-v4.1-flash',
                        mainProvider: 'modlens-tokensapi',
                        models: [
                            {
                                id: 'deepseek-v4.1-flash',
                                name: 'deepseek-v4.1-flash',
                                protocols: ['openai'],
                                visionMode: 'native',
                            },
                            {
                                id: 'qwen3.8-flash-next',
                                name: 'qwen3.8-flash-next',
                                protocols: ['openai'],
                                visionMode: 'bridge',
                            },
                            {
                                id: 'auto',
                                name: 'auto',
                                protocols: ['openai'],
                                visionMode: 'native',
                                visionCapabilitySource: 'default',
                            },
                        ],
                    }),
                }),
                class {},
            );
            if (!loaded) throw new Error('client module was not registered');

            const rawGroups = [
                {
                    id: 'modlens-tokensapi',
                    name: 'TokensAPI (modlens vision)',
                    models: [
                        { id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' },
                        { id: 'qwen3.8-flash-next', name: 'qwen3.8-flash-next' },
                    ],
                },
                {
                    id: 'tokensapi',
                    name: 'TokensAPI',
                    models: [
                        { id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' },
                        { id: 'auto', name: 'auto' },
                    ],
                },
            ];
            type Selection = { provider: string; model: string };
            // DSH 0.2 shows the catalogue default as `current` before a Session chooses.
            const hostDefault: Selection = {
                provider: 'deepseek-official',
                model: 'deepseek-flash',
            };
            const managed: Selection = {
                provider: 'modlens-tokensapi',
                model: 'deepseek-v4.1-flash',
            };
            const qwen: Selection = { provider: own.provider, model: own.model };
            // The Host's Session list re-derives when a Session's durable model
            // projection or its directory is read, and tells its subscribers on the
            // next microtask. The cap stops the fake, not the plugin, so a plugin
            // that answers every notice with another read fails here instead of
            // hanging the run.
            const listListeners = new Set<() => void>();
            let notices = 0;
            const NOTICE_CAP = 400;
            const notifyList = () => {
                if (notices >= NOTICE_CAP) return;
                notices += 1;
                queueMicrotask(() => {
                    for (const listener of [...listListeners]) listener();
                });
            };
            let projectionReads = 0;
            const selected: Array<{ sessionId: string; selection: Selection }> = [];
            const createDirectory = (sessionId: string, next: Selection | null) => {
                const state = {
                    current: next ?? hostDefault,
                    groups: rawGroups.map((group) => ({ ...group, models: [...group.models] })),
                    failures: [] as unknown[],
                };
                const listeners = new Set<() => void>();
                return {
                    sessionId,
                    state,
                    projected: {
                        getSnapshot: () => {
                            projectionReads += 1;
                            notifyList();
                            return { lastUsed: next, next };
                        },
                        subscribe: () => () => undefined,
                    },
                    store: {
                        getSnapshot: () => state,
                        subscribe: (listener: () => void) => {
                            listeners.add(listener);
                            return () => listeners.delete(listener);
                        },
                        update: (mutator: (draft: typeof state) => void) => {
                            mutator(state);
                            for (const listener of [...listeners]) listener();
                        },
                    },
                    load: async () => ({ groups: rawGroups, failures: [] }),
                    select: async (selection: Selection) => {
                        selected.push({ sessionId, selection });
                        state.current = selection;
                        next = selection;
                    },
                };
            };
            const directories = new Map([
                ['session-qwen', createDirectory('session-qwen', qwen)],
                ['session-blank', createDirectory('session-blank', null)],
            ]);
            class Resolver {
                live = { directories: { values: new Set<ReturnType<typeof createDirectory>>() } };
                directoryFor(sessionId: string) {
                    const directory = directories.get(sessionId);
                    if (!directory) throw new Error(`unknown Session ${sessionId}`);
                    this.live.directories.values.add(directory);
                    notifyList();
                    return directory;
                }
            }
            const resolver = new Resolver();
            const settle = async () => {
                for (let index = 0; index < 200; index++) await Promise.resolve();
            };

            loaded
                .factory(() => ({}))
                .__manager.registerManagerSection({
                    inject: (
                        _services: string[],
                        callback: (scope: Record<string, unknown>) => void,
                    ) =>
                        callback({
                            sessions: {
                                list: {
                                    getSnapshot: () => ({ ids: [...directories.keys()], byId: {} }),
                                    subscribe: (listener: () => void) => {
                                        listListeners.add(listener);
                                        return () => listListeners.delete(listener);
                                    },
                                },
                                subagentAddress: () => undefined,
                            },
                            modelDirectories: resolver,
                            slots: { inject: () => undefined },
                        }),
                });
            await settle();

            // Open the conversation that switched to qwen after its first answer.
            const opened = resolver.directoryFor('session-qwen');
            await settle();
            const readsAfterOpen = projectionReads;
            // More list changes (the trajectory page, a new message) come in.
            for (let index = 0; index < 5; index++) notifyList();
            await settle();

            expect(notices).toBeLessThan(NOTICE_CAP);
            // Judged once: later list notices do not read the Session's choice again.
            expect(projectionReads).toBe(readsAfterOpen);
            // The Session keeps its own model, and nothing was selected for it.
            // The composer shows the managed routes as one TokensAPI group.
            expect(opened.state.current.model).toBe(qwen.model);
            expect(selected.filter((entry) => entry.sessionId === 'session-qwen')).toEqual([]);

            // A Session without a choice still gets the saved model.
            const blank = resolver.directoryFor('session-blank');
            await settle();
            expect(blank.state.current.model).toBe(managed.model);
            expect(selected.filter((entry) => entry.sessionId === 'session-blank')).toEqual([
                { sessionId: 'session-blank', selection: managed },
            ]);
            expect(notices).toBeLessThan(NOTICE_CAP);
        });

    it('releases the resolver hook on disposal even without a Session-list subscription', async () => {
        let loaded:
            | {
                  factory: (require: () => unknown) => {
                      __manager: { registerManagerSection: (ctx: Record<string, unknown>) => void };
                  };
              }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            async () => ({
                ok: true,
                json: async () => ({
                    provider: 'TokensAPI',
                    authenticated: true,
                    mainModel: 'deepseek-v4-flash',
                    mainProvider: 'modlens-tokensapi',
                    models: [
                        {
                            id: 'deepseek-v4-flash',
                            name: 'deepseek-v4-flash',
                            protocols: ['openai'],
                        },
                    ],
                }),
            }),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');

        const state = {
            current: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
            groups: [
                {
                    id: 'deepseek-official',
                    name: 'DeepSeek',
                    models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }],
                },
                {
                    id: 'modlens-tokensapi',
                    name: 'TokensAPI (modlens vision)',
                    models: [
                        { id: 'deepseek-v4-flash', name: 'deepseek-v4-flash (modlens vision)' },
                    ],
                },
            ],
            failures: [] as unknown[],
        };
        const listeners = new Set<() => void>();
        const directory = {
            sessionId: 'session-only',
            projected: { getSnapshot: () => ({ next: null }), subscribe: () => () => undefined },
            store: {
                getSnapshot: () => state,
                subscribe: (listener: () => void) => {
                    listeners.add(listener);
                    return () => listeners.delete(listener);
                },
                update: (mutator: (draft: typeof state) => void) => {
                    mutator(state);
                    for (const listener of [...listeners]) listener();
                },
            },
            load: async () => ({ groups: state.groups, failures: [] }),
            select: async (selection: { provider: string; model: string }) => {
                state.current = selection;
            },
        };
        class Resolver {
            live = { directories: { values: new Set<typeof directory>() } };
            directoryFor(sessionId: string) {
                if (sessionId !== 'session-only') throw new Error(`unknown Session ${sessionId}`);
                return directory;
            }
        }
        const resolver = new Resolver();
        const baseSubscribe = directory.store.subscribe;
        let dispose: (() => void) | undefined;

        loaded
            .factory(() => ({}))
            .__manager.registerManagerSection({
                inject: (_services: string[], callback: (scope: Record<string, unknown>) => void) =>
                    callback({
                        // DSH 0.2 drops `current`; this Host also exposes no list subscription.
                        sessions: {
                            list: { getSnapshot: () => ({ ids: ['session-only'], byId: {} }) },
                            subagentAddress: () => undefined,
                        },
                        modelDirectories: resolver,
                        slots: { inject: () => undefined },
                    }),
                effect: (factory: () => () => void) => {
                    dispose = factory();
                },
            });
        for (let index = 0; index < 30; index++) await Promise.resolve();

        resolver.directoryFor('session-only');
        for (let index = 0; index < 30; index++) await Promise.resolve();
        expect(Object.hasOwn(resolver, 'directoryFor')).toBe(true);
        expect(directory.store.subscribe).not.toBe(baseSubscribe);

        if (!dispose) throw new Error('disposal was not registered');
        dispose();
        // The Host keeps its own resolver method and store once the plugin is gone.
        expect(Object.hasOwn(resolver, 'directoryFor')).toBe(false);
        expect(resolver.directoryFor('session-only')).toBe(directory);
        expect(directory.store.subscribe).toBe(baseSubscribe);
    });

    it.each([false, true])(
        'persists conversation selection and native route changes (%s)',
        async (native) => {
            let loaded:
                | {
                      factory: (require: (id: string) => unknown) => {
                          __manager: {
                              registerManagerSection: (ctx: Record<string, unknown>) => void;
                          };
                      };
                  }
                | undefined;
            const calls: Array<{ url: string; init?: { method?: string; body?: string } }> = [];
            const fetchStub = async (url: string, init?: { method?: string; body?: string }) => {
                calls.push({ url, init });
                if (init?.method !== 'POST') {
                    return {
                        ok: true,
                        json: async () => ({
                            provider: 'TokensAPI',
                            authenticated: true,
                            mainModel: 'deepseek-v4-flash',
                            activeMainModel: 'deepseek-v4-flash',
                            mainProvider: 'modlens-tokensapi',
                        }),
                    };
                }
                return {
                    ok: true,
                    json: async () => ({
                        provider: 'TokensAPI',
                        authenticated: true,
                        mainModel: JSON.parse(init?.body || '{}').model,
                        activeMainModel: JSON.parse(init?.body || '{}').model,
                        mainProvider:
                            native && JSON.parse(init?.body || '{}').model !== 'deepseek-v4-flash'
                                ? 'tokensapi'
                                : 'modlens-tokensapi',
                    }),
                };
            };
            const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
            run(
                {
                    __ModuleLoader__: {
                        load: (definition: typeof loaded) => (loaded = definition),
                    },
                },
                {},
                fetchStub,
                class {},
            );
            if (!loaded) throw new Error('client module was not registered');

            const state = {
                current: null as null | { provider: string; model: string },
                groups: [
                    {
                        id: 'tokensapi',
                        models: [{ id: 'deepseek-v4-flash' }, { id: 'deepseek-v3.2' }],
                    },
                    {
                        id: 'modlens-tokensapi',
                        models: [{ id: 'deepseek-v4-flash' }, { id: 'deepseek-v3.2' }],
                    },
                ],
                failures: [],
            };
            const listeners = new Set<() => void>();
            const store = {
                getSnapshot: () => state,
                subscribe: (listener: () => void) => {
                    listeners.add(listener);
                    return () => listeners.delete(listener);
                },
                update: (mutator: (draft: typeof state) => void) => {
                    mutator(state);
                    for (const listener of [...listeners]) listener();
                },
            };
            let directory: {
                store: typeof store;
                load: () => Promise<typeof state>;
                select: (selection: {
                    provider: string;
                    model: string;
                    reasoningEffort?: string;
                }) => Promise<void>;
            };
            // What the Host itself was asked to select; the composer store only
            // shows a presentation of it (one list under a fixed id).
            const hostSelections: Array<{
                provider: string;
                model: string;
                reasoningEffort?: string;
            }> = [];
            directory = {
                store,
                load: async () => state,
                select: async (selection) => {
                    hostSelections.push(selection);
                    state.current = selection;
                },
            };

            loaded
                .factory(() => ({}))
                .__manager.registerManagerSection({
                    inject: (
                        _services: string[],
                        callback: (scope: Record<string, unknown>) => void,
                    ) =>
                        callback({
                            sessions: {
                                list: {
                                    getSnapshot: () => ({ current: 'session-user-choice' }),
                                    subscribe: () => () => undefined,
                                },
                                subagentAddress: () => undefined,
                            },
                            modelDirectories: { directoryFor: () => directory },
                            slots: { inject: () => undefined },
                        }),
                });
            for (let index = 0; index < 30; index++) await Promise.resolve();

            // select() settles on the Host's own result; saving the pick to the
            // route runs after it, so the route write is read once it has landed.
            const settle = async () => {
                for (let index = 0; index < 30; index++) await Promise.resolve();
            };
            await directory.select({
                provider: 'modlens-tokensapi',
                model: 'deepseek-v3.2',
                reasoningEffort: 'high',
            });
            await settle();
            const selections = calls.filter(
                (call) => JSON.parse(call.init?.body || '{}').action === 'selectMainModel',
            );
            expect(JSON.parse(selections.at(-1)?.init?.body || '{}')).toEqual({
                action: 'selectMainModel',
                provider: 'modlens-tokensapi',
                model: 'deepseek-v3.2',
            });
            // The Host was asked for the resolved route...
            expect(hostSelections.at(-1)).toEqual({
                provider: native ? 'tokensapi' : 'modlens-tokensapi',
                model: 'deepseek-v3.2',
                reasoningEffort: 'high',
            });
            // ...while the composer shows one list under a fixed id, whichever
            // route is in use, so a route flip never rebuilds it.
            expect(state.current).toEqual({
                provider: 'tokensapi',
                model: 'deepseek-v3.2',
                reasoningEffort: 'high',
            });
            expect(state.groups.map((group) => group.id)).toEqual(['tokensapi']);
            if (native) {
                await directory.select({ provider: 'tokensapi', model: 'deepseek-v4-flash' });
                await settle();
                expect(hostSelections.at(-1)).toEqual({
                    provider: 'modlens-tokensapi',
                    model: 'deepseek-v4-flash',
                });
                expect(state.current).toEqual({
                    provider: 'tokensapi',
                    model: 'deepseek-v4-flash',
                });
                expect(state.groups.map((group) => group.id)).toEqual(['tokensapi']);
                expect(
                    calls.filter(
                        (call) => JSON.parse(call.init?.body || '{}').action === 'selectMainModel',
                    ),
                ).toHaveLength(2);
            }
        },
    );

    it('shows a cross-protocol model and reconfigures the Host after settling the pick', async () => {
        let loaded:
            | {
                  factory: (require: () => unknown) => {
                      __manager: { registerManagerSection: (ctx: Record<string, unknown>) => void };
                  };
              }
            | undefined;
        const models = [
            {
                id: 'deepseek-v4-flash',
                name: 'DeepSeek V4 Flash',
                protocols: [{ id: 'openai-completions' }],
                visionMode: 'bridge',
            },
            {
                id: 'claude-opus-5',
                name: 'Claude Opus 5',
                protocols: [{ id: 'anthropic-messages' }],
                visionMode: 'native',
            },
        ];
        const events: string[] = [];
        const fetchStub = async (_url: string, init?: { method?: string; body?: string }) => {
            if (
                init?.method === 'POST' &&
                JSON.parse(init.body || '{}').action === 'awaitMainModel'
            ) {
                return { ok: true, json: async () => ({ failure: null }) };
            }
            if (init?.method === 'POST') {
                events.push(`post:${JSON.parse(init.body || '{}').model}`);
                return {
                    ok: true,
                    json: async () => ({
                        provider: 'TokensAPI',
                        authenticated: true,
                        mainModel: 'claude-opus-5',
                        activeMainModel: 'claude-opus-5',
                        mainProvider: 'tokensapi',
                        models,
                    }),
                };
            }
            return {
                ok: true,
                json: async () => ({
                    provider: 'TokensAPI',
                    authenticated: true,
                    mainModel: 'deepseek-v4-flash',
                    activeMainModel: 'deepseek-v4-flash',
                    mainProvider: 'modlens-tokensapi',
                    models,
                }),
            };
        };
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            fetchStub,
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');

        const state = {
            current: { provider: 'modlens-tokensapi', model: 'deepseek-v4-flash' },
            groups: [
                {
                    id: 'modlens-tokensapi',
                    name: 'TokensAPI',
                    models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
                },
            ],
            failures: [],
        };
        const listeners = new Set<() => void>();
        const store = {
            getSnapshot: () => state,
            subscribe: (listener: () => void) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
            update: (mutator: (draft: typeof state) => void) => {
                mutator(state);
                for (const listener of [...listeners]) listener();
            },
        };
        const directory = {
            store,
            load: async () => {
                events.push('load:anthropic');
                state.groups = [
                    {
                        id: 'tokensapi',
                        name: 'TokensAPI',
                        models: [{ id: 'claude-opus-5', name: 'Claude Opus 5' }],
                    },
                ];
                for (const listener of [...listeners]) listener();
                return state;
            },
            select: async (selection: { provider: string; model: string }) => {
                events.push(`select:${selection.provider}/${selection.model}`);
                state.current = selection;
            },
        };
        loaded
            .factory(() => ({}))
            .__manager.registerManagerSection({
                inject: (_services: string[], callback: (scope: Record<string, unknown>) => void) =>
                    callback({
                        sessions: {
                            list: {
                                getSnapshot: () => ({ current: 'session-cross-protocol' }),
                                subscribe: () => () => undefined,
                            },
                            subagentAddress: () => undefined,
                        },
                        modelDirectories: { directoryFor: () => directory },
                        slots: { inject: () => undefined },
                    }),
            });
        for (let index = 0; index < 30; index++) await Promise.resolve();

        // The Host's own catalog is what the composer shows.
        expect(state.groups[0]?.models.map((entry) => entry.id)).toEqual(['deepseek-v4-flash']);
        await directory.select({ provider: 'modlens-tokensapi', model: 'claude-opus-5' });
        // The Host confirms the pick first, which is what closes the composer's
        // menu; the route write and the reselect through the switched route
        // follow it instead of holding it open.
        expect(events).toEqual(['select:modlens-tokensapi/claude-opus-5', 'post:claude-opus-5']);
        for (let index = 0; index < 30; index++) await Promise.resolve();

        expect(events).toEqual([
            'select:modlens-tokensapi/claude-opus-5',
            'post:claude-opus-5',
            'load:anthropic',
            'select:tokensapi/claude-opus-5',
        ]);
        expect(state.current).toEqual({ provider: 'tokensapi', model: 'claude-opus-5' });
        // Reloading after the route switch brings the Host's new catalog through
        // unchanged; nothing is projected on top of it.
        expect(state.groups[0]?.models.map((entry) => entry.id)).toEqual(['claude-opus-5']);
    });

    it('keeps the composer still: no spinner, no loading flash, one stable list', async () => {
        let loaded:
            | {
                  factory: (require: () => unknown) => {
                      __manager: { registerManagerSection: (ctx: Record<string, unknown>) => void };
                  };
              }
            | undefined;
        const models = [
            {
                id: 'deepseek-v4-flash',
                name: 'DeepSeek V4 Flash',
                protocols: [{ id: 'openai-completions' }],
                visionMode: 'bridge',
            },
            {
                id: 'claude-opus-5',
                name: 'Claude Opus 5',
                protocols: [{ id: 'anthropic-messages' }],
                visionMode: 'native',
            },
        ];
        const events: string[] = [];
        const fetchStub = async (_url: string, init?: { method?: string; body?: string }) => {
            if (
                init?.method === 'POST' &&
                JSON.parse(init.body || '{}').action === 'awaitMainModel'
            ) {
                return { ok: true, json: async () => ({ failure: null }) };
            }
            if (init?.method === 'POST') {
                events.push(`post:${JSON.parse(init.body || '{}').model}`);
                return {
                    ok: true,
                    json: async () => ({
                        provider: 'TokensAPI',
                        authenticated: true,
                        mainModel: 'claude-opus-5',
                        activeMainModel: 'claude-opus-5',
                        mainProvider: 'tokensapi',
                        models,
                    }),
                };
            }
            return {
                ok: true,
                json: async () => ({
                    provider: 'TokensAPI',
                    authenticated: true,
                    mainModel: 'deepseek-v4-flash',
                    activeMainModel: 'deepseek-v4-flash',
                    mainProvider: 'modlens-tokensapi',
                    models,
                }),
            };
        };
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            fetchStub,
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');

        const state = {
            current: { provider: 'modlens-tokensapi', model: 'deepseek-v4-flash' },
            groups: [
                {
                    id: 'modlens-tokensapi',
                    name: 'TokensAPI',
                    models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
                },
            ],
            failures: [],
            status: 'ready',
            pending: null as null | { provider: string; model: string },
        };
        const listeners = new Set<() => void>();
        const store = {
            getSnapshot: () => state,
            subscribe: (listener: () => void) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
            update: (mutator: (draft: typeof state) => void) => {
                mutator(state);
                for (const listener of [...listeners]) listener();
            },
        };
        const directory = {
            store,
            load: async () => {
                events.push('load:anthropic');
                state.status = 'loading';
                for (const listener of [...listeners]) listener();
                state.status = 'ready';
                state.groups = [
                    {
                        id: 'tokensapi',
                        name: 'TokensAPI',
                        models: [{ id: 'claude-opus-5', name: 'Claude Opus 5' }],
                    },
                ];
                for (const listener of [...listeners]) listener();
                return state;
            },
            select: async (selection: { provider: string; model: string }) => {
                events.push(`select:${selection.provider}/${selection.model}`);
                state.status = 'selecting';
                state.pending = selection;
                for (const listener of [...listeners]) listener();
                await Promise.resolve();
                state.current = selection;
                state.pending = null;
                state.status = 'ready';
                for (const listener of [...listeners]) listener();
            },
        };
        loaded
            .factory(() => ({}))
            .__manager.registerManagerSection({
                inject: (_services: string[], callback: (scope: Record<string, unknown>) => void) =>
                    callback({
                        sessions: {
                            list: {
                                getSnapshot: () => ({ current: 'session-cross-protocol' }),
                                subscribe: () => () => undefined,
                            },
                            subagentAddress: () => undefined,
                        },
                        modelDirectories: { directoryFor: () => directory },
                        slots: { inject: () => undefined },
                    }),
            });
        for (let index = 0; index < 30; index++) await Promise.resolve();

        // Everything the composer would render from here on.
        type Seen = {
            status: string;
            pending: unknown;
            ids: string[];
            groups: unknown;
            model?: string;
        };
        const seen: Seen[] = [];
        store.subscribe(() => {
            const snapshot = store.getSnapshot();
            seen.push({
                status: snapshot.status,
                pending: snapshot.pending,
                ids: snapshot.groups.map((group) => group.id),
                groups: snapshot.groups,
                model: snapshot.current?.model,
            });
            if (
                snapshot.current?.model === 'claude-opus-5' &&
                !events.includes('shown:claude-opus-5')
            ) {
                events.push('shown:claude-opus-5');
            }
        });

        // 1. A Host catalog refresh with the same content changes nothing shown:
        //    no loading state, and the very same list object stays in place.
        const listBefore = state.groups;
        state.status = 'loading';
        for (const listener of [...listeners]) listener();
        state.groups = state.groups.map((group) => ({ ...group, models: [...group.models] }));
        state.status = 'ready';
        for (const listener of [...listeners]) listener();
        expect(state.groups).toBe(listBefore);

        // 2. Picking a model of the other route: shown at once, never spinning,
        //    never loading, always the same one list.
        await directory.select({ provider: 'tokensapi', model: 'claude-opus-5' });
        expect(events.indexOf('shown:claude-opus-5')).toBeGreaterThanOrEqual(0);
        expect(events.indexOf('shown:claude-opus-5')).toBeLessThan(
            events.indexOf('post:claude-opus-5'),
        );
        expect(seen.length).toBeGreaterThan(0);
        for (const frame of seen) {
            expect(frame.status).toBe('ready');
            expect(frame.pending ?? null).toBeNull();
            expect(frame.ids).toEqual(['tokensapi']);
        }
        // The route flip (vision -> native) did not swap the list identity.
        expect(state.groups[0]?.id).toBe('tokensapi');
        expect(state.current).toEqual({ provider: 'tokensapi', model: 'claude-opus-5' });
        // The Host still received the real route.
        expect(events).toContain('select:tokensapi/claude-opus-5');
    });

    it('puts the composer back when the background route switch fails', async () => {
        let loaded:
            | {
                  factory: (require: () => unknown) => {
                      __manager: { registerManagerSection: (ctx: Record<string, unknown>) => void };
                  };
              }
            | undefined;
        const models = [
            {
                id: 'deepseek-v4-flash',
                name: 'DeepSeek V4 Flash',
                protocols: [{ id: 'openai-completions' }],
                visionMode: 'bridge',
            },
            {
                id: 'claude-opus-5',
                name: 'Claude Opus 5',
                protocols: [{ id: 'anthropic-messages' }],
                visionMode: 'native',
            },
        ];
        const events: string[] = [];
        const fetchStub = async (_url: string, init?: { method?: string; body?: string }) => {
            if (
                init?.method === 'POST' &&
                JSON.parse(init.body || '{}').action === 'awaitMainModel'
            ) {
                events.push('await');
                return {
                    ok: true,
                    json: async () => ({
                        failure: {
                            model: 'claude-opus-5',
                            restoredModel: 'deepseek-v4-flash',
                            code: 'route_write_failed',
                            message: 'profile write refused',
                        },
                    }),
                };
            }
            if (init?.method === 'POST') {
                events.push(`post:${JSON.parse(init.body || '{}').model}`);
                return {
                    ok: true,
                    json: async () => ({
                        provider: 'TokensAPI',
                        authenticated: true,
                        mainModel: 'claude-opus-5',
                        activeMainModel: 'claude-opus-5',
                        mainProvider: 'tokensapi',
                        models,
                    }),
                };
            }
            return {
                ok: true,
                json: async () => ({
                    provider: 'TokensAPI',
                    authenticated: true,
                    mainModel: 'deepseek-v4-flash',
                    activeMainModel: 'deepseek-v4-flash',
                    mainProvider: 'modlens-tokensapi',
                    models,
                }),
            };
        };
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            fetchStub,
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');

        const state = {
            current: { provider: 'modlens-tokensapi', model: 'deepseek-v4-flash' },
            groups: [
                {
                    id: 'modlens-tokensapi',
                    name: 'TokensAPI',
                    models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
                },
            ],
            failures: [],
        };
        const listeners = new Set<() => void>();
        const store = {
            getSnapshot: () => state,
            subscribe: (listener: () => void) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
            update: (mutator: (draft: typeof state) => void) => {
                mutator(state);
                for (const listener of [...listeners]) listener();
            },
        };
        const directory = {
            store,
            load: async () => {
                events.push('load:anthropic');
                state.groups = [
                    {
                        id: 'tokensapi',
                        name: 'TokensAPI',
                        models: [{ id: 'claude-opus-5', name: 'Claude Opus 5' }],
                    },
                ];
                for (const listener of [...listeners]) listener();
                return state;
            },
            select: async (selection: { provider: string; model: string }) => {
                events.push(`select:${selection.provider}/${selection.model}`);
                state.current = selection;
            },
        };
        loaded
            .factory(() => ({}))
            .__manager.registerManagerSection({
                inject: (_services: string[], callback: (scope: Record<string, unknown>) => void) =>
                    callback({
                        sessions: {
                            list: {
                                getSnapshot: () => ({ current: 'session-cross-protocol' }),
                                subscribe: () => () => undefined,
                            },
                            subagentAddress: () => undefined,
                        },
                        modelDirectories: { directoryFor: () => directory },
                        slots: { inject: () => undefined },
                    }),
            });
        for (let index = 0; index < 30; index++) await Promise.resolve();

        // The Host's own catalog is what the composer shows.
        expect(state.groups[0]?.models.map((entry) => entry.id)).toEqual(['deepseek-v4-flash']);
        await directory.select({ provider: 'modlens-tokensapi', model: 'claude-opus-5' });

        const errors: unknown[] = [];
        const originalError = console.error;
        console.error = (...args: unknown[]) => errors.push(args.join(' '));
        try {
            for (let index = 0; index < 10; index++)
                await new Promise((resolve) => setTimeout(resolve, 1));
        } finally {
            console.error = originalError;
        }

        // The Host settled the pick first, so the composer's menu had already
        // closed; the failed background write then moved the composer back to
        // the model the Host restored, not silently.
        expect(events).toEqual([
            'select:modlens-tokensapi/claude-opus-5',
            'post:claude-opus-5',
            'load:anthropic',
            'select:tokensapi/claude-opus-5',
            'await',
            'select:modlens-tokensapi/deepseek-v4-flash',
        ]);
        expect(state.current).toEqual({ provider: 'tokensapi', model: 'deepseek-v4-flash' });
        expect(errors.join('\n')).toContain('profile write refused');
    });

    it('rolls the conversation selector back when persisting the choice fails', async () => {
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      __manager: { registerManagerSection: (ctx: Record<string, unknown>) => void };
                  };
              }
            | undefined;
        let postCalls = 0;
        const fetchStub = async (_url: string, init?: { method?: string; body?: string }) => {
            if (init?.method !== 'POST') {
                return {
                    ok: true,
                    json: async () => ({
                        provider: 'TokensAPI',
                        authenticated: true,
                        mainModel: 'deepseek-v4-flash',
                        activeMainModel: 'deepseek-v4-flash',
                        mainProvider: 'modlens-tokensapi',
                    }),
                };
            }
            postCalls += 1;
            return { ok: false, json: async () => ({ error: 'save failed' }) };
        };
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            fetchStub,
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const state = {
            current: { provider: 'modlens-tokensapi', model: 'deepseek-v4-flash' },
            groups: [
                {
                    id: 'modlens-tokensapi',
                    models: [{ id: 'deepseek-v4-flash' }, { id: 'deepseek-v3.2' }],
                },
            ],
            failures: [],
        };
        const store = {
            getSnapshot: () => state,
            subscribe: () => () => undefined,
            update: (mutator: (draft: typeof state) => void) => mutator(state),
        };
        const selected: Array<{ provider: string; model: string }> = [];
        // What the Host's own select resolves with; the wrapper must hand this
        // back untouched or the composer cannot tell a settled pick from a
        // refused one (and would keep its menu open on a pick that worked).
        const hostResult = { ok: true as const, value: undefined };
        const directory = {
            store,
            load: async () => state,
            select: async (selection: { provider: string; model: string }) => {
                selected.push(selection);
                state.current = selection;
                return hostResult;
            },
        };
        loaded
            .factory(() => ({}))
            .__manager.registerManagerSection({
                inject: (_services: string[], callback: (scope: Record<string, unknown>) => void) =>
                    callback({
                        sessions: {
                            list: {
                                getSnapshot: () => ({ current: 'session-rollback' }),
                                subscribe: () => () => undefined,
                            },
                            subagentAddress: () => undefined,
                        },
                        modelDirectories: { directoryFor: () => directory },
                        slots: { inject: () => undefined },
                    }),
            });
        for (let index = 0; index < 30; index++) await Promise.resolve();

        const errors: unknown[] = [];
        const originalError = console.error;
        console.error = (...args: unknown[]) => errors.push(args.join(' '));
        try {
            // The Host settled the pick, so select() resolves with the Host's
            // result and the menu closes; the save is still on its way.
            await expect(
                directory.select({ provider: 'modlens-tokensapi', model: 'deepseek-v3.2' }),
            ).resolves.toBe(hostResult);
            expect(selected).toEqual([{ provider: 'modlens-tokensapi', model: 'deepseek-v3.2' }]);
            for (let index = 0; index < 30; index++) await Promise.resolve();
        } finally {
            console.error = originalError;
        }

        // The save failed, so the pick the Host had accepted is taken back.
        expect(postCalls).toBe(1);
        expect(selected).toEqual([
            { provider: 'modlens-tokensapi', model: 'deepseek-v3.2' },
            { provider: 'modlens-tokensapi', model: 'deepseek-v4-flash' },
        ]);
        // Shown under the one list's fixed id.
        expect(state.current).toEqual({
            provider: 'tokensapi',
            model: 'deepseek-v4-flash',
        });
        // The composer's toast only reports what the Host refused, so a refused
        // save has to leave a trace somewhere.
        expect(errors.join('\n')).toContain('deepseek-v3.2');
    });

    it('switches the currently open session after the managed main model is saved', async () => {
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      __manager: {
                          synchronizeCurrentSessionModel: (
                              sessions: Record<string, unknown>,
                              modelDirectories: Record<string, unknown>,
                              model: string,
                              provider?: string,
                          ) => Promise<boolean>;
                      };
                  };
              }
            | undefined;
        const windowStub = {
            __ModuleLoader__: {
                load: (definition: typeof loaded) => {
                    loaded = definition;
                },
            },
        };
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(windowStub, {}, () => Promise.reject(new Error('unused')), class {});
        if (!loaded) throw new Error('client module was not registered');
        const selected: Array<{ provider: string; model: string }> = [];
        const sessions = {
            list: { getSnapshot: () => ({ current: 'session-1' }) },
            subagentAddress: () => undefined,
        };
        const modelDirectories = {
            directoryFor: (sessionId: string) => {
                expect(sessionId).toBe('session-1');
                return {
                    select: async (selection: { provider: string; model: string }) => {
                        selected.push(selection);
                    },
                };
            },
        };

        const synchronized = await loaded
            .factory(() => ({}))
            .__manager.synchronizeCurrentSessionModel(
                sessions,
                modelDirectories,
                ' qwen3.6-35b-x ',
            );

        expect(synchronized).toBe(true);
        expect(selected).toEqual([{ provider: 'modlens-tokensapi', model: 'qwen3.6-35b-x' }]);
    });

    it('selects the unified managed route for a native multimodal main model', async () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const synchronize = loaded.factory(() => ({})).__manager.synchronizeCurrentSessionModel as (
            sessions: Record<string, unknown>,
            modelDirectories: Record<string, unknown>,
            model: string,
            provider: string,
        ) => Promise<boolean>;
        const selected: Array<{ provider: string; model: string }> = [];

        await expect(
            synchronize(
                {
                    list: { getSnapshot: () => ({ current: 'session-native' }) },
                    subagentAddress: () => undefined,
                },
                {
                    directoryFor: () => ({
                        select: async (selection: { provider: string; model: string }) => {
                            selected.push(selection);
                        },
                    }),
                },
                'claude-opus-4-6',
                'modlens-tokensapi',
            ),
        ).resolves.toBe(true);
        expect(selected).toEqual([{ provider: 'modlens-tokensapi', model: 'claude-opus-4-6' }]);
    });

    it('preserves an existing per-session model during startup synchronization', async () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const synchronize = loaded.factory(() => ({})).__manager.synchronizeCurrentSessionModel as (
            sessions: Record<string, unknown>,
            modelDirectories: Record<string, unknown>,
            model: string,
            provider: string,
            retry: undefined,
            respectExisting: boolean,
        ) => Promise<boolean>;
        const selected: Array<{ provider: string; model: string }> = [];

        await expect(
            synchronize(
                {
                    list: { getSnapshot: () => ({ current: 'session-existing' }) },
                    subagentAddress: () => undefined,
                },
                {
                    directoryFor: () => ({
                        store: {
                            getSnapshot: () => ({
                                current: {
                                    provider: 'other-provider',
                                    model: 'user-selected-model',
                                },
                            }),
                        },
                        select: async (selection: { provider: string; model: string }) => {
                            selected.push(selection);
                        },
                    }),
                },
                'deepseek-v4-flash',
                'modlens-tokensapi',
                undefined,
                true,
            ),
        ).resolves.toBe(false);
        expect(selected).toEqual([]);
    });

    it('selects the fallback wrapper without remapping it to TokensAPI', async () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const synchronize = loaded.factory(() => ({})).__manager.synchronizeCurrentSessionModel as (
            sessions: Record<string, unknown>,
            modelDirectories: Record<string, unknown>,
            model: string,
            provider: string,
        ) => Promise<boolean>;
        const selected: Array<{ provider: string; model: string }> = [];

        await expect(
            synchronize(
                {
                    list: { getSnapshot: () => ({ current: 'session-official' }) },
                    subagentAddress: () => undefined,
                },
                {
                    directoryFor: () => ({
                        select: async (selection: { provider: string; model: string }) => {
                            selected.push(selection);
                        },
                    }),
                },
                'deepseek-chat',
                'modlens-tokens-fallback',
            ),
        ).resolves.toBe(true);
        expect(selected).toEqual([{ provider: 'modlens-tokens-fallback', model: 'deepseek-chat' }]);
    });

    it('waits for the refreshed provider catalog before switching the current session', async () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const synchronize = loaded.factory(() => ({})).__manager.synchronizeCurrentSessionModel as (
            sessions: Record<string, unknown>,
            modelDirectories: Record<string, unknown>,
            model: string,
            provider: string,
            retry: { attempts: number; delayMs: number },
        ) => Promise<boolean>;
        const selected: Array<{ provider: string; model: string }> = [];
        let loads = 0;

        await expect(
            synchronize(
                {
                    list: { getSnapshot: () => ({ current: 'session-refresh' }) },
                    subagentAddress: () => undefined,
                },
                {
                    directoryFor: () => ({
                        load: async () => {
                            loads += 1;
                            return {
                                groups:
                                    loads === 1
                                        ? [
                                              {
                                                  id: 'modlens-tokensapi',
                                                  models: [{ id: 'deepseek-v4-flash' }],
                                              },
                                          ]
                                        : [
                                              {
                                                  id: 'tokensapi',
                                                  models: [{ id: 'claude-opus-4-7' }],
                                              },
                                          ],
                            };
                        },
                        select: async (selection: { provider: string; model: string }) => {
                            selected.push(selection);
                        },
                    }),
                },
                'claude-opus-4-7',
                'tokensapi',
                { attempts: 3, delayMs: 0 },
            ),
        ).resolves.toBe(true);
        expect(loads).toBe(2);
        expect(selected).toEqual([{ provider: 'tokensapi', model: 'claude-opus-4-7' }]);
    });

    it('reloads the shared selector store when a concurrent refresh hides an accepted selection', async () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const synchronize = loaded.factory(() => ({})).__manager.synchronizeCurrentSessionModel as (
            sessions: Record<string, unknown>,
            modelDirectories: Record<string, unknown>,
            model: string,
            provider: string,
            retry: Record<string, number>,
        ) => Promise<boolean>;
        const state = {
            current: null as null | { provider: string; model: string },
            groups: [] as Array<{ id: string; models: Array<{ id: string }> }>,
        };
        let loads = 0;
        let accepted: { provider: string; model: string } | undefined;
        const directory = {
            store: { getSnapshot: () => state },
            load: async () => {
                loads += 1;
                state.groups = [{ id: 'tokensapi', models: [{ id: 'gpt-5.5' }] }];
                // The first load is the pre-selection catalog check. The
                // second represents the Host fact reload after an overlapping
                // refresh won the browser generation and left current null.
                if (loads > 1 && accepted) state.current = accepted;
                return state;
            },
            select: async (selection: { provider: string; model: string }) => {
                accepted = selection;
                // Host accepted it, but the simulated stale refresh owns the
                // client store generation and suppresses select's local echo.
                state.current = null;
            },
        };

        await expect(
            synchronize(
                {
                    list: { getSnapshot: () => ({ current: 'session-raced-selector' }) },
                    subagentAddress: () => undefined,
                },
                { directoryFor: () => directory },
                'gpt-5.5',
                'tokensapi',
                { attempts: 1, delayMs: 0 },
            ),
        ).resolves.toBe(true);
        expect(loads).toBe(2);
        expect(state.current).toEqual({ provider: 'tokensapi', model: 'gpt-5.5' });
    });

    it('waits for the per-session model directory when entering a conversation', async () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const synchronize = loaded.factory(() => ({})).__manager.synchronizeCurrentSessionModel as (
            sessions: Record<string, unknown>,
            modelDirectories: Record<string, unknown>,
            model: string,
            provider: string,
            retry: Record<string, number>,
        ) => Promise<boolean>;
        let resolutions = 0;
        const selected: Array<{ provider: string; model: string }> = [];

        await expect(
            synchronize(
                {
                    list: { getSnapshot: () => ({ current: 'session-entering' }) },
                    subagentAddress: () => undefined,
                },
                {
                    directoryFor: () => {
                        resolutions += 1;
                        if (resolutions === 1) throw new Error('session scope not mounted yet');
                        return {
                            load: async () => ({
                                groups: [{ id: 'tokensapi', models: [{ id: 'gpt-5.5' }] }],
                            }),
                            select: async (selection: { provider: string; model: string }) => {
                                selected.push(selection);
                            },
                        };
                    },
                },
                'gpt-5.5',
                'tokensapi',
                { attempts: 2, delayMs: 0 },
            ),
        ).resolves.toBe(true);
        expect(resolutions).toBe(2);
        expect(selected).toEqual([{ provider: 'tokensapi', model: 'gpt-5.5' }]);
    });

    it('does not select a model that never appears in the refreshed catalog', async () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const synchronize = loaded.factory(() => ({})).__manager.synchronizeCurrentSessionModel as (
            sessions: Record<string, unknown>,
            modelDirectories: Record<string, unknown>,
            model: string,
            provider: string,
            retry: { attempts: number; delayMs: number },
        ) => Promise<boolean>;
        let selects = 0;

        await expect(
            synchronize(
                {
                    list: { getSnapshot: () => ({ current: 'session-timeout' }) },
                    subagentAddress: () => undefined,
                },
                {
                    directoryFor: () => ({
                        load: async () => ({
                            groups: [
                                {
                                    id: 'modlens-tokensapi',
                                    models: [{ id: 'deepseek-v4-flash' }],
                                },
                            ],
                        }),
                        select: async () => {
                            selects += 1;
                        },
                    }),
                },
                'claude-opus-4-7',
                'tokensapi',
                { attempts: 2, delayMs: 0 },
            ),
        ).rejects.toMatchObject({ code: 'missingModel' });
        expect(selects).toBe(0);
    });

    it('recovers when one catalog refresh fails before the new model appears', async () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const synchronize = loaded.factory(() => ({})).__manager.synchronizeCurrentSessionModel as (
            sessions: Record<string, unknown>,
            modelDirectories: Record<string, unknown>,
            model: string,
            provider: string,
            retry: { attempts: number; delayMs: number },
        ) => Promise<boolean>;
        let loads = 0;
        const selected: Array<{ provider: string; model: string }> = [];

        await expect(
            synchronize(
                {
                    list: { getSnapshot: () => ({ current: 'session-recover' }) },
                    subagentAddress: () => undefined,
                },
                {
                    directoryFor: () => ({
                        load: async () => {
                            loads += 1;
                            if (loads === 1) throw new Error('adapter refresh in progress');
                            return {
                                groups: [
                                    {
                                        id: 'tokensapi',
                                        models: [{ id: 'claude-opus-4-7' }],
                                    },
                                ],
                            };
                        },
                        select: async (selection: { provider: string; model: string }) => {
                            selected.push(selection);
                        },
                    }),
                },
                'claude-opus-4-7',
                'tokensapi',
                { attempts: 3, delayMs: 0 },
            ),
        ).resolves.toBe(true);
        expect(loads).toBe(2);
        expect(selected).toEqual([{ provider: 'tokensapi', model: 'claude-opus-4-7' }]);
    });

    it('leaves no-session and addressed subagent views untouched', async () => {
        let loaded:
            | { factory: (require: () => unknown) => { __manager: Record<string, unknown> } }
            | undefined;
        const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
        run(
            { __ModuleLoader__: { load: (definition: typeof loaded) => (loaded = definition) } },
            {},
            () => Promise.reject(new Error('unused')),
            class {},
        );
        if (!loaded) throw new Error('client module was not registered');
        const synchronize = loaded.factory(() => ({})).__manager.synchronizeCurrentSessionModel as (
            sessions: Record<string, unknown>,
            modelDirectories: Record<string, unknown>,
            model: string,
        ) => Promise<boolean>;
        let selects = 0;
        const directories = {
            directoryFor: () => ({ select: async () => selects++ }),
        };

        await expect(
            synchronize({ list: { getSnapshot: () => ({}) } }, directories, 'qwen3.6-35b-x'),
        ).resolves.toBe(false);
        await expect(
            synchronize(
                {
                    list: { getSnapshot: () => ({ current: 'child' }) },
                    subagentAddress: () => ({ parentSessionId: 'parent' }),
                },
                directories,
                'qwen3.6-35b-x',
            ),
        ).resolves.toBe(false);
        expect(selects).toBe(0);
    });
});

describe('replaced-model notice (T0064)', () => {
    type Node = { type: unknown; props: Record<string, unknown> | null; children: unknown[] };
    const NOTICE = {
        id: 'n-1',
        changes: [
            { kind: 'main', from: 'retired-a', to: 'deepseek-v4-flash-vision-exp' },
            { kind: 'vision', from: 'retired-v', to: 'qwen3.8-flash-next' },
        ],
    };

    function load(
        lang: string,
        fetchMock: unknown = async () => ({ ok: true, json: async () => ({}) }),
    ) {
        let definition: { factory: CallableFunction } | undefined;
        const storage = new Map<string, string>();
        new Function('window', 'document', 'fetch', 'sessionStorage', SOURCE)(
            {
                __ModuleLoader__: {
                    load: (value: { factory: CallableFunction }) => {
                        definition = value;
                    },
                },
            },
            { documentElement: { lang } },
            fetchMock,
            {
                getItem: (key: string) => storage.get(key) ?? null,
                setItem: (key: string, value: string) => storage.set(key, value),
            },
        );
        return { storage, definition: definition as { factory: CallableFunction } };
    }

    function fakeReact(states: unknown[] = []) {
        let cursor = 0;
        const effects: Array<() => unknown> = [];
        return {
            reset: () => {
                cursor = 0;
            },
            effects,
            useState(initial: unknown) {
                const index = cursor++;
                if (!(index in states))
                    states[index] = typeof initial === 'function' ? initial() : initial;
                return [
                    states[index],
                    (value: unknown) => {
                        states[index] = value;
                    },
                ];
            },
            useCallback: (fn: unknown) => fn,
            useEffect: (fn: () => unknown) => {
                effects.push(fn);
            },
            createElement: (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({
                type,
                props,
                children,
            }),
        };
    }

    const texts = (node: unknown): string[] => {
        if (typeof node === 'string') return [node];
        if (!node || typeof node !== 'object') return [];
        if (Array.isArray(node)) return node.flatMap(texts);
        return texts((node as Node).children);
    };
    const findButton = (node: unknown, label: string): Node | undefined => {
        if (!node || typeof node !== 'object') return undefined;
        if (Array.isArray(node)) {
            for (const child of node) {
                const match = findButton(child, label);
                if (match) return match;
            }
            return undefined;
        }
        const element = node as Node;
        if (element.type === 'button' && element.children.includes(label)) return element;
        return findButton(element.children, label);
    };

    it('says which model went offline and what replaced it, in both locales', () => {
        const labels = {
            offlineMain: 'M {from} -> {to}',
            offlineVision: 'V {from} -> {to}',
            offlineFallback: 'F {from} -> {to}',
        };
        const zh = load('zh').definition.factory(() => ({})).__manager;
        // `$&`-style patterns in an id are inserted literally.
        expect(
            zh.modelNoticeLines(labels, {
                id: 'x',
                changes: [...NOTICE.changes, { kind: 'fallback', from: 'a$&', to: 'b' }],
            }),
        ).toEqual([
            'M retired-a -> deepseek-v4-flash-vision-exp',
            'V retired-v -> qwen3.8-flash-next',
            'F a$& -> b',
        ]);
        const manager = load('en').definition.factory(() => ({})).__manager;
        // A malformed notice is no notice; unknown kinds are dropped.
        expect(manager.modelNoticeOf({ modelNotice: { id: 1, changes: [] } })).toBeNull();
        expect(
            manager.modelNoticeOf({
                modelNotice: { id: 'x', changes: [{ kind: 'other', from: 'a', to: 'b' }] },
            }),
        ).toBeNull();
        expect(manager.modelNoticeOf({ modelNotice: NOTICE })).toEqual(NOTICE);
    });

    it('words a model the plugin filters out differently from one TokensAPI took offline', () => {
        const zh = load('zh').definition.factory(() => ({})).__manager;
        const notice = {
            id: 'f',
            changes: [
                {
                    kind: 'main',
                    from: 'gpt-6-sol',
                    to: 'deepseek-v4-flash-vision-exp',
                    reason: 'filtered',
                },
                { kind: 'vision', from: 'retired-v', to: 'qwen3.8-flash-next', reason: 'offline' },
                { kind: 'fallback', from: 'gpt-5.5', to: 'deepseek-chat', reason: 'filtered' },
            ],
        };
        // The reason survives the status parse.
        expect(zh.modelNoticeOf({ modelNotice: notice })).toEqual(notice);
        expect(zh.modelNoticeLines(zh.managerLabels(), notice)).toEqual([
            '模型 gpt-6-sol 在 TokensCowork 中不可用，已切换为 deepseek-v4-flash-vision-exp',
            '视觉模型 retired-v 已下线，已切换为 qwen3.8-flash-next',
            '备用线路模型 gpt-5.5 在 TokensCowork 中不可用，已切换为 deepseek-chat',
        ]);
        const en = load('en').definition.factory(() => ({})).__manager;
        expect(en.modelNoticeLines(en.managerLabels(), notice)[0]).toBe(
            'Model gpt-6-sol is not available in TokensCowork; switched to deepseek-v4-flash-vision-exp.',
        );
    });

    it('shows the notice on the settings page until it is dismissed there', async () => {
        const posts: Array<Record<string, unknown>> = [];
        const fetchMock = vi.fn(async (_url: string, options?: RequestInit) => {
            if (options?.method === 'POST') posts.push(JSON.parse(String(options.body)));
            return {
                ok: true,
                json: async () => ({
                    provider: 'TokensAPI',
                    authenticated: true,
                    channel: 'tokensapi',
                }),
            };
        });
        const { definition } = load('zh', fetchMock);
        const manager = definition.factory(() => ({})).__manager;
        const state = {
            provider: 'TokensAPI',
            authenticated: true,
            channel: 'tokensapi',
            mainModel: 'deepseek-v4-flash-vision-exp',
            visionModel: 'qwen3.8-flash-next',
            modelsAvailable: true,
            models: [],
            official: { configured: false },
            modelNotice: NOTICE,
        };
        const states: unknown[] = [state];
        const react = fakeReact(states);
        const section = manager.ModelManagerSection(
            react,
            async () => {},
            () => {},
        );
        react.reset();
        const tree = section();
        const lines = texts(tree);
        expect(lines).toContain('模型 retired-a 已下线，已切换为 deepseek-v4-flash-vision-exp');
        expect(lines).toContain('视觉模型 retired-v 已下线，已切换为 qwen3.8-flash-next');

        const dismiss = findButton(tree, '知道了');
        expect(dismiss).toBeDefined();
        (dismiss?.props?.onClick as CallableFunction | undefined)?.();
        await vi.waitFor(() =>
            expect(posts).toEqual([{ action: 'dismissModelNotice', id: 'n-1' }]),
        );
        // The answer carries no notice, so the banner goes away.
        await vi.waitFor(() =>
            expect((states[0] as { modelNotice?: unknown }).modelNotice).toBeUndefined(),
        );
        react.reset();
        expect(texts(section()).some((line) => line.includes('已下线'))).toBe(false);
    });

    it('toasts a notice once through the Host overlay seat, fed by any status response', async () => {
        const body = { provider: 'TokensAPI', authenticated: true, modelNotice: NOTICE };
        const { definition, storage } = load('zh', async () => ({
            ok: true,
            json: async () => body,
        }));
        const Toast = () => null;
        const react = fakeReact();
        const required: string[] = [];
        const manager = definition.factory((name: string) => {
            required.push(name);
            if (name === '@deepseek-ai/dsh-client-ui-primitives') return { Toast };
            if (name === 'react') return react;
            return {};
        }).__manager;
        const registered: Array<{ meta: Record<string, unknown>; Component: CallableFunction }> =
            [];
        const injected: string[] = [];
        manager.mountModelNoticeToast({
            slots: {
                inject: (name: string, body: () => Generator<unknown>) => {
                    injected.push(name);
                    for (const _ of body()) {
                        // Drain the registration generator like the slot host does.
                    }
                },
                register: (meta: Record<string, unknown>, Component: CallableFunction) => {
                    registered.push({ meta, Component });
                    return () => {};
                },
            },
        });
        expect(injected).toEqual(['shell.overlay']);
        expect(registered[0].meta).toMatchObject({
            name: 'shell.overlay',
            id: 'tokens-model-offline-notice',
        });
        const Component = registered[0].Component;

        react.reset();
        expect(Component()).toBeNull();
        // Mount: the component subscribes to the notice feed.
        for (const effect of react.effects.splice(0)) effect();

        // Any full status response feeds the toast.
        await (await manager.managerFetch('/tokens/model-manager')).json();
        react.reset();
        const toast = Component() as Node;
        expect(toast.type).toBe(Toast);
        expect(toast.props).toMatchObject({
            text: '模型 retired-a 已下线，已切换为 deepseek-v4-flash-vision-exp；视觉模型 retired-v 已下线，已切换为 qwen3.8-flash-next',
            holdMs: 8000,
        });

        // Once it has run its course it is not shown again, reloads included.
        (toast.props?.onDone as CallableFunction | undefined)?.();
        expect(storage.get('tokens-model-manager:toasted-notice')).toBe('n-1');
        react.reset();
        expect(Component()).toBeNull();
    });

    it('keeps the settings-page notice only when the Host has no Toast primitive', () => {
        const { definition } = load('en');
        const manager = definition.factory(() => ({})).__manager;
        const inject = vi.fn();
        manager.mountModelNoticeToast({ slots: { inject, register: vi.fn() } });
        expect(inject).not.toHaveBeenCalled();
    });
});

describe('settings page registered before the start-up status answers', () => {
    afterEach(() => vi.useRealTimers());
    type Node = { type: unknown; props: Record<string, unknown> | null; children: unknown[] };
    const texts = (node: unknown): string[] => {
        if (typeof node === 'string') return [node];
        if (!node || typeof node !== 'object') return [];
        if (Array.isArray(node)) return node.flatMap(texts);
        return texts((node as Node).children);
    };
    const findButton = (node: unknown, label: string): Node | undefined => {
        if (!node || typeof node !== 'object') return undefined;
        if (Array.isArray(node)) {
            for (const child of node) {
                const match = findButton(child, label);
                if (match) return match;
            }
            return undefined;
        }
        const element = node as Node;
        if (element.type === 'button' && element.children.includes(label)) return element;
        return findButton(element.children, label);
    };

    function start(fetchMock: unknown) {
        let definition: { factory: CallableFunction } | undefined;
        new Function('window', 'document', 'fetch', SOURCE)(
            {
                __ModuleLoader__: {
                    load: (value: { factory: CallableFunction }) => {
                        definition = value;
                    },
                },
            },
            { documentElement: { lang: 'zh-CN' } },
            fetchMock,
        );
        let bump = 0;
        const effects: Array<() => unknown> = [];
        const react = {
            useState: (initial: unknown) => [initial, () => bump++],
            useEffect: (fn: () => unknown) => {
                effects.push(fn);
            },
            useCallback: (fn: unknown) => fn,
            createElement: (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({
                type,
                props,
                children,
            }),
        };
        const registered: Array<{ meta: Record<string, unknown>; Component: CallableFunction }> =
            [];
        const disposers: Array<() => void> = [];
        const manager = definition?.factory((name: string) =>
            name === 'react' ? react : {},
        ).__manager;
        manager.registerManagerSection({
            inject: (_services: string[], callback: (scope: Record<string, unknown>) => void) =>
                callback({
                    sessions: { list: { getSnapshot: () => ({}) } },
                    modelDirectories: {},
                    slots: {
                        inject: (name: string, body: () => Generator<unknown>) => {
                            if (name !== 'settings.section') return;
                            for (const _ of body()) {
                                // Drain the registration generator like the slot host does.
                            }
                        },
                        register: (meta: Record<string, unknown>, Component: CallableFunction) => {
                            registered.push({ meta, Component });
                            return () => {};
                        },
                    },
                }),
            effect: (factory: () => () => void) => {
                disposers.push(factory());
            },
        });
        return { registered, effects, disposers, renders: () => bump };
    }

    it('registers 「模型」 at once, reports a timed-out start-up with a retry, and fills in once it answers', async () => {
        vi.useFakeTimers();
        let stalled = true;
        const fetchMock = vi.fn(async (_url: string, options?: RequestInit) => {
            if (stalled) {
                // A busy Host: the request never answers until it is aborted.
                return await new Promise((_resolve, reject) => {
                    options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
                });
            }
            return {
                ok: true,
                json: async () => ({
                    provider: 'TokensAPI',
                    authenticated: false,
                    mainModel: 'deepseek-v4.1-flash',
                }),
            };
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const page = start(fetchMock);
            expect(page.registered).toHaveLength(1);
            expect(page.registered[0].meta).toMatchObject({
                name: 'settings.section',
                id: 'models',
                order: 10,
            });
            const Gate = page.registered[0].Component;
            expect(texts(Gate())).toContain('正在加载模型设置…');
            // Mount: the page subscribes to the start-up.
            for (const effect of page.effects.splice(0)) effect();

            // The 25 s request limit passes: an error with a retry, never a missing page.
            await vi.advanceTimersByTimeAsync(25_000);
            const failed = Gate();
            expect(texts(failed)).toContain('请求超时，请重试');
            const retry = findButton(failed, '重试');
            expect(retry).toBeDefined();
            expect(page.renders()).toBeGreaterThan(0);
            expect(error).not.toHaveBeenCalled();

            // The Host settles; the person retries and gets the real page.
            stalled = false;
            const onRetry = retry?.props?.onClick as CallableFunction;
            onRetry();
            expect(texts(Gate())).toContain('正在加载模型设置…');
            await vi.advanceTimersByTimeAsync(0);
            const ready = Gate() as Node;
            expect(typeof ready.type).toBe('function');
            expect((ready.type as { name: string }).name).toBe('TokensModelManager');
            // The scheduled automatic retry was replaced by the manual one.
            const calls = fetchMock.mock.calls.length;
            await vi.advanceTimersByTimeAsync(60_000);
            expect(fetchMock.mock.calls.length).toBe(calls);
        } finally {
            warn.mockRestore();
            error.mockRestore();
        }
    });

    it('retries a failed start-up on its own with a growing delay and stops when disposed', async () => {
        vi.useFakeTimers();
        const fetchMock = vi.fn(async () => {
            throw new TypeError('Failed to fetch');
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const page = start(fetchMock);
            await vi.advanceTimersByTimeAsync(0);
            expect(fetchMock).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(2_000);
            expect(fetchMock).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(4_999);
            expect(fetchMock).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(1);
            expect(fetchMock).toHaveBeenCalledTimes(3);
            for (const dispose of page.disposers) dispose();
            await vi.advanceTimersByTimeAsync(120_000);
            expect(fetchMock).toHaveBeenCalledTimes(3);
        } finally {
            warn.mockRestore();
        }
    });
});
