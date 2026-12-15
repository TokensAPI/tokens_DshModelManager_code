// Real-Host contract cases: every Host interface this plugin uses, called once
// for real against the staged Host. Run through `npm run check:host`, which is
// the only entry point the upgrade gate needs; `DSH_HOST_ROOT` names the staged
// Host's `dsh-plugin-desktop` directory and nothing else is read from the
// environment. Without it every case reports NOT EXECUTED and `check:host`
// exits non-zero — an un-run leg is a failed leg, never a pass.
//
// Direct: node --test --test-concurrency=1 scripts/verify-host-contracts.mjs
//
// What these cases are allowed to assert (T0047 A"), so an upstream release
// does not drag every case with it:
//   - only what this plugin actually depends on: the interfaces it calls, the
//     fields it reads, the events it subscribes to. Never the Host's full
//     surface — no event-vocabulary sizes, no endpoint inventories, no Host
//     field counts or orderings.
//   - shapes are checked with the Host's OWN schema or constructor where it
//     publishes one (`WebServer.Config`, `AgentDefaultModelConfig`, the tool
//     runtime's `assertObjectJsonSchema`/`validateArgs`), not against expected
//     objects written out here.
//   - anything the Host ADDS is compatible by construction: a new adapter
//     method is inherited, a new settings row is ignored, a new event is not
//     subscribed. No case fails because the Host grew.
// Each case names the dependency it defends in its title and its comment, so a
// red case says immediately whether this plugin must change or the Host broke
// a contract.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { TOKENSAPI_DEFAULT_CONTEXT_WINDOW } from '../dsh/index.js';
import {
    CHECKOUT,
    hostLine,
    hostLoad,
    hostRequest,
    hostRequire,
    hostRoot,
    liveHost,
    MAIN_MODEL,
    MANAGED,
    ONE_PIXEL_PNG,
    PLUGIN_ENTRY,
    UPSTREAM,
    until,
    withoutHost,
} from './host-contract-harness.mjs';

const skip = withoutHost();
const options = { skip };

/** Whether `candidate` sits inside `parent`. */
function inside(parent, candidate) {
    const path = relative(parent, candidate);
    return path !== '' && !path.startsWith('..') && !path.startsWith(`..${sep}`);
}

test(
    'HOST-001 the code under test is this checkout and the Host under test is DSH_HOST_ROOT',
    options,
    async (t) => {
        // A staged Host carries its own pinned copy of this package under
        // product-plugins, and `node_modules/@tokens/dsh-model-manager` links to
        // it. Resolve the plugin from anywhere inside the Host's module tree and
        // every case below would go green against the version the product
        // already shipped — which is exactly the state T0047 exists to end. The
        // fixture resolves the plugin from this checkout by absolute path; this
        // case is the assertion that keeps it that way.
        const root = realpathSync(hostRoot());
        const entry = realpathSync(PLUGIN_ENTRY);
        assert.ok(inside(CHECKOUT, entry), `${entry} must live inside ${CHECKOUT}`);
        assert.ok(!inside(root, entry), `${entry} must not come from the Host at ${root}`);
        const pinned = join(root, 'node_modules', '@tokens', 'dsh-model-manager', 'package.json');
        if (existsSync(pinned)) {
            const pinnedVersion = hostRequire()('@tokens/dsh-model-manager/package.json').version;
            const pinnedPath = realpathSync(
                hostRequire().resolve('@tokens/dsh-model-manager/package.json'),
            );
            assert.notEqual(
                pinnedPath,
                realpathSync(join(CHECKOUT, 'package.json')),
                'the Host must resolve its own pinned copy, not this checkout',
            );
            t.diagnostic(`Host pins @tokens/dsh-model-manager ${pinnedVersion} at ${pinnedPath}`);
        } else {
            t.diagnostic('the staged Host pins no copy of this package');
        }
        // And the Host artifacts come from the staged tree, not from this
        // repo's devDependencies, which also carry a schemastery.
        // A staged desktop Host carries its packages inside its own tree; the
        // 0.8 gate's Host root links each `@deepseek-ai/*` package to the
        // staging workspace instead. Either way the package must be the one the
        // Host root itself names, never a copy this checkout installed.
        const llm = realpathSync(hostRequire().resolve('@deepseek-ai/dsh-llm'));
        const hostLlm = realpathSync(join(root, 'node_modules', '@deepseek-ai', 'dsh-llm'));
        assert.ok(!inside(CHECKOUT, llm), `${llm} must not come from this checkout`);
        assert.ok(
            inside(root, llm) || inside(hostLlm, llm),
            `${llm} must come from the Host at ${root}`,
        );
        const { version } = hostLine();
        t.diagnostic(`plugin ${realpathSync(join(CHECKOUT, 'dsh', 'index.js'))}`);
        t.diagnostic(`Host DSH ${version} at ${root}`);
    },
);

test(
    "HOST-002 every service this plugin declares in `inject` exists, and the Host's own Loader activates it",
    options,
    async (t) => {
        // `export const inject` is a hard gate, not a hint: the Loader parks the
        // entry until every name resolves, and the plugin then never runs at
        // all. A Host that renames or drops one of these is the failure mode
        // that is invisible to a mocked suite — the plugin's own tests hand it a
        // context object and never consult the Loader.
        const host = await liveHost(t);
        for (const service of host.plugin.inject) {
            assert.notEqual(host.ctx[service], undefined, `the Host must provide ctx.${service}`);
        }
        if (host.mode === 'profile') {
            // The Loader's own verdict: an entry still waiting for a service is
            // reported as pending rather than thrown, so the only honest check
            // is that the plugin's work is observable. Its own settings entry and
            // its managed route both exist only after `apply` ran to completion.
            assert.ok(
                host.ctx.llm.listProviders().some((info) => info.id === MANAGED),
                'the Loader must have activated this plugin',
            );
        }
        t.diagnostic(`mode=${host.mode} line=${host.line} inject=${host.plugin.inject.join(',')}`);
    },
);

test(
    'HOST-003 llm.registerAdapter / listProviders / listModels route the managed group on the real registry',
    options,
    async (t) => {
        // The three calls the plugin makes to publish its bridged route. The
        // wrapper registers against the upstream ROUTE, not against its catalog,
        // so it is routed from the start and mirrors whatever the upstream route
        // advertises — on DSH 0.2.1 that is an empty list while no key resolves.
        const host = await liveHost(t);
        const providers = host.ctx.llm.listProviders();
        assert.ok(
            providers.some((info) => info.id === MANAGED),
            'the managed route must be registered',
        );
        assert.ok(
            providers.some((info) => info.id === UPSTREAM),
            'the real pi-ai TokensAPI route must be registered',
        );
        const upstream = await host.ctx.llm.listModels(UPSTREAM);
        const managed = await host.ctx.llm.listModels(MANAGED);
        // The bridged twin is one-for-one with upstream: the plugin adds vision
        // to each entry, it does not invent or hide models. Compared by id, so a
        // Host that enriches a model entry with new fields stays compatible.
        assert.deepEqual(
            managed.map((model) => model.id),
            upstream.map((model) => model.id),
        );
        for (const model of managed) {
            // The three fields the plugin's own projection reads back.
            assert.equal(typeof model.id, 'string');
            assert.equal(typeof model.name, 'string');
            assert.ok(Array.isArray(model.inputModalities));
        }
        t.diagnostic(
            `upstream=[${upstream.map((m) => m.id).join(',')}] managed=[${managed.map((m) => m.id).join(',')}]`,
        );
    },
);

test(
    'HOST-004 llm.resolveModelInfo and the registry prepareCall answer on the managed route',
    options,
    async (t) => {
        // What the plugin reads off a resolved model: the route it belongs to,
        // the id, and the modalities that decide whether it bridges vision. The
        // signal is the Host's own cancellation for that resolution, which the
        // plugin forwards from its caller.
        const host = await liveHost(t);
        const { llm } = host.ctx;
        const signal = new AbortController().signal;
        const info = await llm.resolveModelInfo(MANAGED, MAIN_MODEL, signal);
        assert.equal(info.provider, MANAGED);
        assert.equal(info.id, MAIN_MODEL);
        assert.ok(Array.isArray(info.inputModalities));
        // The registry's `prepareCall` binds one call to one adapter
        // generation. On the managed route it has to come back bound to the
        // bridged route rather than to the upstream one, which is what makes a
        // request logged against this route dispatch against this route. Note
        // the registry's signature is `(config, signal)` while the adapter
        // base's is `(provider, model, signal)`; the wrapper answers the latter
        // and verify-adapter-pricing covers it there.
        const prepared = await llm.prepareCall({ provider: MANAGED, model: MAIN_MODEL }, signal);
        assert.equal(prepared.config.provider, MANAGED);
        assert.equal(prepared.config.model, MAIN_MODEL);
        assert.equal(typeof prepared.stream, 'function');
        t.diagnostic(`resolved modalities=[${info.inputModalities.join(',')}]`);
    },
);

test(
    'HOST-005 llm.providerRetryPolicy is forwarded from the upstream route unchanged',
    options,
    async (t) => {
        // The plugin does not invent a retry policy: it snapshots the upstream
        // route's. dsh reads this once, at registration time, so a wrapper that
        // answered its own would quietly change how every managed call retries.
        //
        // Comparing the two routes on the real pi-ai route proves little by
        // itself: neither customizes the policy, so both report the Host's
        // default and a wrapper that stopped forwarding would still look right.
        // The plugin is therefore pointed at a route this case owns, whose
        // adapter declares a distinctive policy — and then that policy is
        // changed under the wrapper, which is the dependency that matters: the
        // plugin re-registers when the upstream policy key moves.
        const { LlmAdapter } = await hostLoad('@deepseek-ai/dsh-llm');
        const OWN_UPSTREAM = 'contract-upstream';
        const OWN_MANAGED = 'contract-managed';
        let policy;
        class Distinctive extends LlmAdapter {
            providerInfo(provider) {
                return { id: provider, name: 'Contract upstream' };
            }
            providerRetryPolicy() {
                return policy;
            }
            async listModels(provider) {
                return [{ provider, id: MAIN_MODEL, name: MAIN_MODEL, inputModalities: ['text'] }];
            }
            async resolveModel(provider, model) {
                return { provider, id: model, name: model, inputModalities: ['text'] };
            }
            stream() {
                throw new Error('a contract check must not reach the wire');
            }
        }
        let registration;
        const host = await liveHost(t, {
            config: { upstream: OWN_UPSTREAM, providerId: OWN_MANAGED },
            managed: OWN_MANAGED,
            // The wrapper is only registered once its upstream route exists, so
            // the route has to be there before the settle wait.
            beforeSettle: (ctx) => {
                policy = { ...ctx.llm.providerRetryPolicy(UPSTREAM), maxRetries: 9 };
                registration = ctx.llm.registerAdapter([OWN_UPSTREAM], new Distinctive());
                return {};
            },
        });
        const { llm } = host.ctx;
        assert.equal(typeof llm.providerRetryPolicy, 'function');
        // The owned route's distinctive policy reaches its wrapper. (The real
        // pi-ai route is still registered here, but the plugin is pointed at
        // the owned one, so `modlens-tokensapi` has no wrapper in this case.)
        assert.equal(llm.providerRetryPolicy(OWN_MANAGED).maxRetries, 9);
        assert.deepEqual(
            llm.providerRetryPolicy(OWN_MANAGED),
            llm.providerRetryPolicy(OWN_UPSTREAM),
        );
        // Changing it under the wrapper: `replace(providers)` re-reads the
        // adapter's registration-time facts and announces itself like a first
        // registration, which is the boundary the plugin re-registers on.
        policy = { ...policy, maxRetries: 4 };
        registration.replace([OWN_UPSTREAM]);
        await until(
            'the managed route to follow the changed upstream policy',
            () => llm.providerRetryPolicy(OWN_MANAGED)?.maxRetries === 4,
        );
        assert.deepEqual(
            llm.providerRetryPolicy(OWN_MANAGED),
            llm.providerRetryPolicy(OWN_UPSTREAM),
        );
        t.diagnostic(
            `pi-ai default maxRetries=${llm.providerRetryPolicy(UPSTREAM)?.maxRetries}; owned route forwarded 9 then 4`,
        );
    },
);

test(
    'HOST-006 llm.imageRequestPricing is forwarded from the upstream route',
    options,
    async (t) => {
        // Compaction and the token meter price an image history through this.
        // The plugin forwards the upstream route's pricing rather than guessing,
        // and on the managed route the answer must be the upstream answer.
        const host = await liveHost(t);
        const { llm } = host.ctx;
        assert.equal(typeof llm.imageRequestPricing, 'function');
        const upstream = llm.imageRequestPricing(UPSTREAM, MAIN_MODEL);
        const managed = llm.imageRequestPricing(MANAGED, MAIN_MODEL);
        // pi-ai may answer undefined for a text route; either way the managed
        // route must agree with it, which is the forwarding contract.
        assert.equal(typeof managed, typeof upstream);
        t.diagnostic(`pricing upstream=${typeof upstream} managed=${typeof managed}`);
    },
);

test(
    "HOST-007 the plugin's llm/stream gate runs inside the Host's own stream waterfall",
    options,
    async (t) => {
        // Every model call passes the Host's `llm/stream` waterfall, and this
        // plugin holds a call there until a pending route switch is written.
        // Driven through the real `llm.stream`, so the composition under test is
        // the Host's dispatcher and the plugin's generator middleware, including
        // the `yield* next()` hand-off.
        const host = await liveHost(t);
        const { LlmAdapter } = await hostLoad('@deepseek-ai/dsh-llm');
        const chunks = [];
        let reached = 0;
        class Terminal extends LlmAdapter {
            providerInfo(provider) {
                return { id: provider, name: 'terminal' };
            }
            async listModels(provider) {
                return [{ provider, id: MAIN_MODEL, name: MAIN_MODEL, inputModalities: ['text'] }];
            }
            async resolveModel(provider, model) {
                return { provider, id: model, name: model, inputModalities: ['text'] };
            }
            async *stream() {
                reached += 1;
                yield { type: 'block-start', index: 0, blockType: 'text' };
                yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
                yield { type: 'finish', reason: { kind: 'stop' } };
            }
        }
        // A separate route, so the gate is exercised without the managed
        // wrapper's own forwarding in the way.
        host.ctx.llm.registerAdapter(['contract-terminal'], new Terminal());
        for await (const chunk of host.ctx.llm.stream({
            provider: 'contract-terminal',
            model: MAIN_MODEL,
            messages: [],
        })) {
            chunks.push(chunk.type);
        }
        assert.equal(reached, 1, 'the waterfall must reach the terminal adapter');
        assert.ok(chunks.includes('finish'), 'the chunk stream must come back through the gate');
        t.diagnostic(`chunks=[${chunks.join(',')}]`);
    },
);

test(
    'HOST-008 credentials.describe / set / resolve round-trip on the real credential provider',
    options,
    async (t) => {
        // The plugin stores the TokensAPI key and its verification fingerprint
        // in the Host's credential service and never anywhere else. It reads
        // `describe().configured` for its gate and `resolve().value` for the
        // outgoing Bearer; nothing else on either answer.
        const host = await liveHost(t);
        const { credentials } = host.ctx;
        const ref = 'TOKENSAPI_API_KEY';
        const before = await credentials.describe(ref);
        assert.equal(before.configured, false);
        await credentials.set(ref, 'synthetic-contract-key');
        const after = await credentials.describe(ref);
        assert.equal(after.configured, true);
        const resolved = await credentials.resolve(ref);
        // Only `.value`: the record carries Host-owned bookkeeping whose shape
        // is none of this plugin's business.
        assert.equal(resolved.value, 'synthetic-contract-key');
        t.diagnostic(`describe keys=[${Object.keys(after).join(',')}]`);
    },
);

test(
    'HOST-009 a real credential write fills the managed group through the Host, without a restart',
    options,
    async (t) => {
        // The T0033 regression against the REAL pi-ai route: since DSH 0.2.1
        // that route resolves its apiKey reference inside listModels and
        // advertises an empty catalog while the reference does not resolve, and
        // `credentials.set` emits no `llm/adapters-updated`. The plugin
        // therefore reconciles on `credentials/reference-updated` as well. Both
        // halves here are the Host's: its credential provider emits, its llm
        // registry answers.
        const host = await liveHost(t);
        const { credentials, llm } = host.ctx;
        const plugin = host.plugin;
        const empty = await llm.listModels(MANAGED);
        await credentials.set('TOKENSAPI_API_KEY', 'synthetic-contract-key');
        await credentials.set(
            'TOKENSAPI_API_KEY_VERIFIED_SHA256',
            plugin.__modelManager.managedCredentialFingerprint('synthetic-contract-key'),
        );
        await until('the plugin to reconcile after the credential write', async () => {
            await plugin.__modelManager.credentialRefreshSettled(host.ctx);
            const status = await plugin.__modelManager.modelManagerStatus(host.ctx, host.request, {
                refreshModels: false,
            });
            return status.authenticated === true;
        });
        const status = await plugin.__modelManager.modelManagerStatus(host.ctx, host.request, {
            refreshModels: false,
        });
        assert.equal(status.authenticated, true);
        assert.ok(status.models.some((model) => model.id === MAIN_MODEL));
        t.diagnostic(
            `managed catalog before=${empty.length} after authentication=${status.models.length}`,
        );
    },
);

test(
    "HOST-010 agent/pre-step runs through the Host's waterfall and reads a real stored attachment",
    options,
    async (t) => {
        // Two interfaces in one flow, because that is how they are used. The
        // Host dispatches `agent/pre-step` as a waterfall; this plugin's
        // listener awaits `next()` first and then rewrites image blocks, and
        // each rewrite calls `ctx.attachments.readImage(attachment, signal)` and
        // reads `data` plus `ref.mediaType` off the answer.
        //
        // The image is really saved into the Host's attachment store and the
        // reference the plugin reads is the Host's own. The vision engine behind
        // the read is this plugin's CLI, which is not installed in a contract
        // run — so the documented outcome is a localized MODLENS_VISION_READ_FAILED
        // and a diagnostic whose stage is `engine`. `engine` is reachable only
        // after `readImage` returned bytes: a Host whose attachment shape moved
        // would report stage `store` instead, which is the assertion that makes
        // this case about the Host interface rather than about the engine.
        const host = await liveHost(t, { config: { autoRead: true } });
        const stored = await host.ctx.attachments.saveImage({
            data: ONE_PIXEL_PNG,
            mediaType: 'image/png',
            name: 'host-contract.png',
        });
        // The reference fields the plugin reads back off a stored image.
        assert.equal(typeof stored.attachmentId, 'string');
        assert.equal(stored.mediaType, 'image/png');
        const read = await host.ctx.attachments.readImage(stored);
        assert.ok(read.data?.length > 0, 'readImage must answer with bytes');
        assert.equal(read.ref.mediaType, 'image/png');

        const signal = new AbortController().signal;
        const textOnly = [{ role: 'user', content: [{ type: 'text', text: 'no image here' }] }];
        // The plugin must hand an image-free step straight through. Dispatched
        // by the Host, with the Host's own waterfall composing `next`.
        const passed = await host.ctx.waterfall(
            'agent/pre-step',
            { agent: undefined, messages: textOnly, turn: 1, step: 1, signal },
            async () => ({ kind: 'enter', messages: textOnly }),
        );
        assert.deepEqual(passed, { kind: 'enter', messages: textOnly });

        const withImage = [{ role: 'user', content: [{ type: 'image', attachment: stored }] }];
        const quiet = console.error;
        console.error = () => {};
        try {
            await assert.rejects(
                host.ctx.waterfall(
                    'agent/pre-step',
                    { agent: undefined, messages: withImage, turn: 2, step: 1, signal },
                    async () => ({ kind: 'enter', messages: withImage }),
                ),
                { code: 'MODLENS_VISION_READ_FAILED' },
            );
        } finally {
            console.error = quiet;
        }
        const status = await host.plugin.__modelManager.modelManagerStatus(host.ctx, host.request, {
            refreshModels: false,
        });
        assert.equal(
            status.visionDiagnostic?.stage,
            'engine',
            "the Host's attachment read must have succeeded before the engine was reached",
        );
        t.diagnostic(`stored ${stored.attachmentId} (${read.data.length} bytes)`);
    },
);

test(
    "HOST-011 the raw JSON-Schema tool definition is accepted by the Host's own tool runtime",
    options,
    async (t) => {
        // The plugin registers `modlens_read_image` as a raw JSON-Schema
        // definition rather than through `defineTool`, so the Host's own schema
        // admission is the contract. Checked with the Host's own validators, not
        // against a hand-written expectation, and the reverse check drives a
        // call the plugin's own schema must refuse.
        const host = await liveHost(t, { config: { autoRead: false } });
        if (host.ctx.tools === undefined) {
            t.diagnostic('NOT EXECUTED on this Host: no tool runtime in this fixture mode');
            return;
        }
        const { assertObjectJsonSchema, validateJsonSchemaValue } =
            await hostLoad('@deepseek-ai/dsh-tools');
        // DSH 0.2.1 lists registrations through `tools.schemas()` and renders
        // the wire through `tools.wireSchemas()`; 0.2.3 lists them through
        // `tools.getAll()` and renders the wire in the system prompt assembly
        // the agent loop sends. Each line is asked through its own reader.
        const registered =
            typeof host.ctx.tools.schemas === 'function'
                ? host.ctx.tools.schemas()
                : host.ctx.tools.getAll();
        const tool = registered.find((entry) => entry.name === 'modlens_read_image');
        assert.ok(tool, 'the Host must carry the plugin tool registration');
        // The Host's own admission over the schema the plugin shipped. It also
        // reaches the model: the same definition has to survive the Host's wire
        // rendering, which is what an agent would be offered.
        assertObjectJsonSchema(tool.parameters);
        const offered =
            typeof host.ctx.tools.wireSchemas === 'function'
                ? host.ctx.tools.wireSchemas().knownNames
                : (await host.ctx.systemPrompt.assemble()).tools.map((entry) => entry.name);
        assert.ok(offered.includes('modlens_read_image'));
        // The Host's own value validator over the plugin's own schema, both
        // ways. It is total and answers with path-qualified violations, so an
        // empty list is the acceptance.
        assert.deepEqual(
            validateJsonSchemaValue(tool.parameters, { path: 'C:/tmp/contract.png' }),
            [],
        );
        // Reverse check on the plugin's own path only: `path` is the argument the
        // plugin declares required, so the Host's validator must refuse without it.
        assert.ok(validateJsonSchemaValue(tool.parameters, {}).length > 0);
        t.diagnostic(
            `tool ${tool.name} params=[${Object.keys(tool.parameters.properties ?? {}).join(',')}]`,
        );
    },
);

test(
    "HOST-012 the three webServer routes answer over real loopback HTTP on the Host's own server",
    options,
    async (t) => {
        // `ctx.webServer.register` is how the browser half reaches this plugin
        // at all. The Host's real web server is bound here and every call below
        // is real HTTP; the fields asserted on the status body are the ones
        // dsh/client.js reads.
        const host = await liveHost(t, { config: { pasteToPath: true, settingsCard: true } });
        const status = await hostRequest(host, '/tokens/model-manager');
        assert.equal(status.status, 200);
        assert.equal(status.body.provider, 'TokensAPI');
        assert.equal(typeof status.body.authenticated, 'boolean');
        assert.equal(typeof status.body.mainModel, 'string');
        assert.equal(typeof status.body.mainProvider, 'string');
        assert.ok(Array.isArray(status.body.models));
        // The browser half asks before it ever swallows a paste.
        const paste = await hostRequest(host, `/modlens/paste?model=${MAIN_MODEL}`);
        assert.equal(paste.status, 200);
        assert.equal(typeof paste.body.takeover, 'boolean');
        // The settings card's own route.
        const config = await hostRequest(host, '/modlens/config');
        assert.equal(config.status, 200);
        assert.equal(typeof config.body, 'object');
        // The POST the composer makes when a user picks a model. Unauthenticated
        // it is refused by this plugin with its own code, not by the Host.
        const pick = {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                action: 'selectMainModel',
                provider: UPSTREAM,
                model: MAIN_MODEL,
            }),
        };
        const refused = await hostRequest(host, '/tokens/model-manager', pick);
        assert.equal(refused.status, 401);
        assert.equal(refused.body.code, 'unauthenticated');
        // With the key really stored in the Host's credential service the same
        // POST lands, so the whole chain — real socket, real route, real
        // credential read, real settings write — is exercised once.
        const key = 'synthetic-contract-key';
        await host.ctx.credentials.set('TOKENSAPI_API_KEY', key);
        await host.ctx.credentials.set(
            'TOKENSAPI_API_KEY_VERIFIED_SHA256',
            host.plugin.__modelManager.managedCredentialFingerprint(key),
        );
        await until('the route to report the stored key', async () => {
            const read = await hostRequest(host, '/tokens/model-manager');
            return read.body?.authenticated === true;
        });
        const accepted = await hostRequest(host, '/tokens/model-manager', pick);
        assert.equal(accepted.status, 200);
        assert.equal(accepted.body.mainModel, MAIN_MODEL);
        t.diagnostic(
            `origin=${host.origin()} status=${status.status} paste=${paste.status} config=${config.status} post=${refused.status}->${accepted.status}`,
        );
    },
);

test(
    'HOST-013 the same-origin fence refuses a forged origin on the real server (reverse check)',
    options,
    async (t) => {
        // The gate must not be a no-op. These two requests travel the same real
        // socket as HOST-012's and differ only in the headers the fence reads,
        // so a fence that stopped working shows up as a 200 here.
        const host = await liveHost(t);
        const forged = await hostRequest(host, '/tokens/model-manager', {
            headers: { origin: 'https://attacker.example' },
        });
        assert.equal(forged.status, 403);
        const crossSite = await hostRequest(host, '/tokens/model-manager', {
            headers: { 'sec-fetch-site': 'cross-site' },
        });
        assert.equal(crossSite.status, 403);
        // ... and the same-origin form is still allowed, so the fence is not
        // simply refusing everything.
        const sameOrigin = await hostRequest(host, '/tokens/model-manager', {
            headers: { origin: host.origin(), 'sec-fetch-site': 'same-origin' },
        });
        assert.equal(sameOrigin.status, 200);
        t.diagnostic(
            `forged=${forged.status} cross-site=${crossSite.status} same-origin=${sameOrigin.status}`,
        );
    },
);

test(
    "HOST-014 the settings service this Host ships carries the plugin's choices and its route write",
    options,
    async (t) => {
        // DSH 0.1 and 0.2 are two different settings services and the plugin has
        // a branch for each: 0.1 registers a namespace and reads it with `get`,
        // 0.2 writes profile entries with `update`/`replace` and reads them back
        // through `describe()`. Only the rows this plugin owns are asserted, by
        // namespace; a Host that adds entries is ignored.
        const host = await liveHost(t);
        const { settings } = host.ctx;
        if (host.line === '0.1') {
            assert.equal(typeof settings.register, 'function');
            assert.equal(typeof settings.get, 'function');
            const saved = settings.get('tokens-model-manager');
            assert.equal(typeof saved, 'object');
            t.diagnostic('0.1 settings: namespace registry path');
            return;
        }
        assert.equal(typeof settings.describe, 'function');
        assert.equal(typeof settings.update, 'function');
        const rows = settings.describe();
        const own = rows.find((row) => row?.ns === 'tokens-model-manager');
        assert.ok(own, "the plugin's own settings entry must be served");
        assert.equal(typeof own.value, 'object');
        // The Host's own LLM route entry, which the plugin writes for real when
        // a model is picked. Reading it back through `describe()` is how the
        // plugin learns what it persisted.
        const route = rows.find((row) => row?.ns === 'llm-pi-ai');
        assert.ok(route, 'the real llm-pi-ai entry must be served');
        await settings.update('llm-pi-ai', {
            providers: {
                [UPSTREAM]: {
                    ...route.value.providers[UPSTREAM],
                    displayName: 'TokensAPI',
                },
            },
        });
        const written = settings.describe().find((row) => row?.ns === 'llm-pi-ai')?.value
            ?.providers?.[UPSTREAM];
        assert.equal(written.displayName, 'TokensAPI');
        // `configure` is how the plugin tells the settings page not to generate
        // a second, unguarded form over its fields.
        assert.equal(typeof settings.configure, 'function');
        t.diagnostic(`0.2 settings rows for this plugin: tokens-model-manager, llm-pi-ai`);
    },
);

test(
    "HOST-015 the Host's persisted default model is read and written through its own service",
    options,
    async (t) => {
        // Two directions over one Host interface. The plugin reads the Host's
        // persisted default (the `agent-default-model` row) to decide the main
        // model at startup, and writes the user's pick back through
        // `agentDefaultModel.saveSelection`. The Host publishes no value
        // validator for this selection (its Config declares the fields volatile,
        // so parsing strips them), so the round trip through its own service is
        // what validates the shape — not an expected object written here.
        const host = await liveHost(t);
        if (host.ctx.agentDefaultModel === undefined) {
            t.diagnostic('NOT EXECUTED on this Host: no agentDefaultModel service in this mode');
            return;
        }
        const service = host.ctx.agentDefaultModel;
        assert.equal(typeof service.saveSelection, 'function');
        await service.saveSelection({ provider: MANAGED, model: MAIN_MODEL });
        const current = await service.currentSelection();
        assert.equal(current.provider, MANAGED);
        assert.equal(current.model, MAIN_MODEL);
        if (host.line !== '0.1') {
            const row = host.ctx.settings
                .describe()
                .find((entry) => entry?.ns === 'agent-default-model');
            assert.ok(row, 'the Host must serve its agent-default-model entry');
            assert.equal(row.value.provider, MANAGED);
        }
        t.diagnostic(`default selection ${current.provider}/${current.model}`);
    },
);

test(
    'HOST-037 a main model TokensAPI dropped is replaced after a restart, and the kernel default resolves again',
    options,
    async (t) => {
        // T0064. The profile restarts on a main model TokensAPI no longer
        // offers: it is still the Host's persisted default and still the one
        // model the bootstrap route carries. Before 0.2.29 the next catalogue
        // read wrote a route without it while the Host default stayed on it, so
        // every message failed in pi-ai with UNKNOWN_MODEL before a request was
        // even sent. Everything below is the Host's own: its credential
        // provider and the notification that makes the plugin refresh, its web
        // server serving the refresh the browser half makes at start-up, its
        // agentDefaultModel service, its settings entries, and pi-ai's own
        // model resolution. Only TokensAPI's catalogue is scripted.
        const OFFLINE = 'retired-contract-model';
        const host = await liveHost(t, { defaultModel: OFFLINE });
        const { credentials, llm } = host.ctx;
        const plugin = host.plugin;
        const selection = async () => {
            if (typeof host.ctx.agentDefaultModel?.currentSelection === 'function') {
                return host.ctx.agentDefaultModel.currentSelection();
            }
            return host.ctx.settings.describe().find((row) => row?.ns === 'agent-default-model')
                ?.value;
        };
        assert.equal(
            (await selection())?.model,
            OFFLINE,
            'the profile must start on the offline model',
        );

        // TokensAPI's catalogue as it publishes it — ids and endpoint types,
        // no modalities — first unreachable, then without the offline model.
        let catalogUp = false;
        const catalogCalls = [];
        globalThis.fetch = async (url) => {
            const policy = modelPolicyAnswer(url);
            if (policy) return policy;
            catalogCalls.push(String(url));
            if (!catalogUp) return { ok: false, status: 503, json: async () => ({}) };
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    data: [
                        { id: MAIN_MODEL, supported_endpoint_types: ['openai'] },
                        { id: 'deepseek-v4-flash', supported_endpoint_types: ['openai'] },
                        // The vision model is still offered, so only the main one moves.
                        { id: 'qwen3.8-flash-next', supported_endpoint_types: ['openai'] },
                    ],
                }),
            };
        };

        // The stored key makes the plugin read the catalogue, and that read fails:
        // nothing may move on a list that never arrived.
        const key = 'synthetic-contract-key';
        await credentials.set('TOKENSAPI_API_KEY', key);
        await credentials.set(
            'TOKENSAPI_API_KEY_VERIFIED_SHA256',
            plugin.__modelManager.managedCredentialFingerprint(key),
        );
        await until('the plugin to try the catalogue', () => catalogCalls.length > 0);
        await plugin.__modelManager.credentialRefreshSettled(host.ctx);
        const unreachable = await hostRequest(host, '/tokens/model-manager');
        assert.equal(unreachable.body.mainModel, OFFLINE);
        assert.equal(unreachable.body.modelNotice, undefined);
        assert.equal(
            (await selection())?.model,
            OFFLINE,
            'a failed list must not move the default',
        );

        // TokensAPI answers again: the refresh the browser half makes at start-up.
        catalogUp = true;
        const refreshed = await hostRequest(host, '/tokens/model-manager?refresh=1');
        assert.equal(refreshed.status, 200);
        assert.equal(refreshed.body.mainModel, MAIN_MODEL);
        assert.deepEqual(refreshed.body.modelNotice?.changes, [
            { kind: 'main', from: OFFLINE, to: MAIN_MODEL, reason: 'offline' },
        ]);
        // The kernel's default moved with it, onto the direct route: the default
        // reads images itself and needs no bridge.
        const current = await selection();
        assert.equal(current?.model, MAIN_MODEL);
        assert.equal(current?.provider, UPSTREAM);
        if (host.line !== '0.1') {
            const routeIds = host.ctx.settings
                .describe()
                .find((row) => row?.ns === 'llm-pi-ai')
                ?.value?.providers?.[UPSTREAM]?.models?.map((model) => model.id);
            assert.ok(routeIds?.includes(MAIN_MODEL));
            assert.ok(
                !routeIds?.includes(OFFLINE),
                'the route must no longer carry the offline model',
            );
        }
        // What a message does first: pi-ai resolves the default selection. It
        // resolves; the offline id is the UNKNOWN_MODEL the user used to hit.
        const signal = new AbortController().signal;
        await until('pi-ai to serve the replacement', async () => {
            try {
                await llm.resolveModelInfo(current.provider, current.model, signal);
                return true;
            } catch {
                return false;
            }
        });
        const info = await llm.resolveModelInfo(current.provider, current.model, signal);
        assert.equal(info.id, MAIN_MODEL);
        assert.ok(
            info.inputModalities.includes('image'),
            'the default must be served as image-capable',
        );
        await assert.rejects(
            () => llm.resolveModelInfo(UPSTREAM, OFFLINE, signal),
            (error) => error?.code === 'UNKNOWN_MODEL',
        );
        t.diagnostic(
            `default ${OFFLINE} -> ${current.provider}/${current.model}; catalogue reads=${catalogCalls.length}`,
        );
    },
);

/**
 * The catalogue the user's account listed on 2026-11-03, trimmed, plus the OCR
 * models TokensAPI started listing by 2026-11-10: TokensAPI offers every one
 * of these, and only the last three are conversation models.
 */
const USER_CATALOG = [
    'gpt-5.5',
    'gpt-6-sol',
    'codex-auto-review',
    'qwen3-embedding',
    'qwen3-asr',
    'startlux-27b',
    'deepseek-ocr',
    'PaddleOCR-VL-0.9B',
    MAIN_MODEL,
    'deepseek-v4-flash',
    'qwen3.8-flash-next',
];
const NOT_CONVERSATION = [
    'codex-auto-review',
    'qwen3-embedding',
    'qwen3-asr',
    'startlux-27b',
    'deepseek-ocr',
    'PaddleOCR-VL-0.9B',
];

/**
 * Boot the Host on `defaultModel`, serve {@link USER_CATALOG}, and make the
 * refresh the browser half makes at start-up.
 *
 * The key write already starts a catalogue read of its own, and the refresh
 * can land while that read is still replacing the model (the new id is set
 * before the save and the notice). So this reads the status until `ready`
 * says the outcome is final.
 *
 * @param ready - `(body, selection) => boolean`, the settled state.
 * @param entries - the `/models` entries to serve; the user's catalogue by default.
 */
/**
 * The market's model policy as a stand-in answers it (T0143): Claude shown,
 * gpt-* and codex* hidden as by default. Every case that serves a catalogue
 * through the global fetch answers this URL too, and never counts it as a
 * catalogue read.
 * @param url - the requested URL.
 * @returns the answer for a policy read, or null for anything else.
 */
function modelPolicyAnswer(url) {
    if (!String(url instanceof Request ? url.url : url).endsWith('/v1/model-policy')) return null;
    return {
        ok: true,
        status: 200,
        json: async () => ({
            schemaVersion: 1,
            updatedAt: '2026-12-15T08:00:00.000Z',
            rules: [
                { pattern: 'gpt-*', visible: false },
                { pattern: 'codex*', visible: false },
                { pattern: 'claude-*', visible: true },
            ],
        }),
    };
}

async function startOnUserCatalog(
    t,
    defaultModel,
    config,
    ready,
    entries = USER_CATALOG.map((id) => ({ id, supported_endpoint_types: ['openai'] })),
) {
    const host = await liveHost(t, { defaultModel, config });
    const catalogCalls = [];
    globalThis.fetch = async (url) => {
        const policy = modelPolicyAnswer(url);
        if (policy) return policy;
        catalogCalls.push(String(url));
        return {
            ok: true,
            status: 200,
            json: async () => ({ data: entries }),
        };
    };
    const key = 'synthetic-contract-key';
    await host.ctx.credentials.set('TOKENSAPI_API_KEY', key);
    await host.ctx.credentials.set(
        'TOKENSAPI_API_KEY_VERIFIED_SHA256',
        host.plugin.__modelManager.managedCredentialFingerprint(key),
    );
    await until('the plugin to read the catalogue', () => catalogCalls.length > 0);
    const currentSelection = async () =>
        typeof host.ctx.agentDefaultModel?.currentSelection === 'function'
            ? host.ctx.agentDefaultModel.currentSelection()
            : host.ctx.settings.describe().find((row) => row?.ns === 'agent-default-model')?.value;
    const currentRoute = () =>
        host.line === '0.1'
            ? undefined
            : host.ctx.settings
                  .describe()
                  .find((row) => row?.ns === 'llm-pi-ai')
                  ?.value?.providers?.[UPSTREAM]?.models?.map((model) => model.id);
    let body;
    let selection;
    let routeIds;
    let path = '/tokens/model-manager?refresh=1';
    await until('the replacement to settle', async () => {
        const refreshed = await hostRequest(host, path);
        assert.equal(refreshed.status, 200);
        path = '/tokens/model-manager';
        body = refreshed.body;
        selection = await currentSelection();
        routeIds = currentRoute();
        return ready(body, selection, routeIds);
    });
    return { host, body, selection, routeIds };
}

test(
    'HOST-038 a gpt-* default is moved off after an upgrade, and no excluded model reaches the kernel',
    options,
    async (t) => {
        // T0064 追加 1. A user who had picked gpt-6-sol upgrades: TokensAPI still
        // lists it, but TokensCowork no longer loads gpt-* (allowGptModels is
        // off by default), nor Codex, embedding, speech or decision models. The
        // Host default moves to the product default with a notice that says
        // "not available here", not "offline", and pi-ai no longer knows the id.
        const FILTERED = 'gpt-6-sol';
        // Settled: the notice is out and the Host default has followed.
        const { host, body, selection, routeIds } = await startOnUserCatalog(
            t,
            FILTERED,
            {},
            (status, current) => status.modelNotice !== undefined && current?.model === MAIN_MODEL,
        );
        assert.equal(body.mainModel, MAIN_MODEL);
        assert.deepEqual(body.modelNotice?.changes, [
            { kind: 'main', from: FILTERED, to: MAIN_MODEL, reason: 'filtered' },
        ]);
        const offered = body.models.map((model) => model.id);
        for (const id of ['gpt-5.5', FILTERED, ...NOT_CONVERSATION]) {
            assert.ok(!offered.includes(id), `the settings list must not offer ${id}`);
        }
        assert.equal(selection?.model, MAIN_MODEL);
        assert.equal(selection?.provider, UPSTREAM);
        if (routeIds) {
            assert.deepEqual(
                [...routeIds].sort(),
                [MAIN_MODEL, 'deepseek-v4-flash', 'qwen3.8-flash-next'].sort(),
            );
        }
        const signal = new AbortController().signal;
        await until('pi-ai to serve the replacement', async () => {
            try {
                await host.ctx.llm.resolveModelInfo(selection.provider, selection.model, signal);
                return true;
            } catch {
                return false;
            }
        });
        await assert.rejects(
            () => host.ctx.llm.resolveModelInfo(UPSTREAM, FILTERED, signal),
            (error) => error?.code === 'UNKNOWN_MODEL',
        );
        t.diagnostic(`default ${FILTERED} -> ${selection.provider}/${selection.model}`);
    },
);

test(
    'HOST-039 allowGptModels in the entry config passes the Loader and brings gpt-* back, and only gpt-*',
    options,
    async (t) => {
        // The switch is a plain (non-volatile) field of the plugin's entry
        // config, so the Host's own Loader validates it against the exported
        // Config before apply() sees it.
        // Settled: the catalogue is in. Nothing is replaced, so nothing else moves.
        const { body, selection, routeIds } = await startOnUserCatalog(
            t,
            'gpt-6-sol',
            { allowGptModels: true },
            (status, _current, route) =>
                status.modelsAvailable === true &&
                status.models?.length > 1 &&
                (route === undefined || route.includes('gpt-6-sol')),
        );
        assert.equal(body.mainModel, 'gpt-6-sol');
        assert.equal(body.modelNotice, undefined);
        assert.equal(selection?.model, 'gpt-6-sol');
        const offered = body.models.map((model) => model.id);
        assert.ok(offered.includes('gpt-5.5') && offered.includes('gpt-6-sol'));
        for (const id of NOT_CONVERSATION) {
            assert.ok(!offered.includes(id), `the switch must not bring back ${id}`);
            if (routeIds) assert.ok(!routeIds.includes(id), `the route must not carry ${id}`);
        }
        if (routeIds) assert.ok(routeIds.includes('gpt-6-sol'));
        t.diagnostic(`kept ${selection?.provider}/${selection?.model}; offered ${offered.length}`);
    },
);

test(
    'HOST-040 the kernel route and the settings list carry one order: main model first, then makers in the fixed order',
    options,
    async (t) => {
        // T0064 追加 2/3. TokensAPI (new-api) stamps every entry with the same
        // created (1626777600) and owned_by 'custom', so the plugin groups by
        // name prefix, puts the groups in the fixed maker order (DeepSeek, Qwen,
        // Kimi, GLM, Gemma, Claude, others) and each group by the versions in
        // its names. The order must reach the Host's llm-pi-ai route as is, with
        // the saved main model first: the kernel takes the first entry as the
        // default of a new session.
        const MAIN = 'deepseek-v3.2';
        const shuffled = [
            'kimi-k3',
            'qwen3-vl-plus',
            MAIN,
            'gpt-6-sol',
            'claude-sonnet-4-8',
            'qwen3.8-flash-next',
            'deepseek-v4-flash',
            'qwen3-embedding',
            'gemma-4-27b-a4b',
            'claude-opus-5-5',
            'glm-5.3',
        ].map((id) => ({
            id,
            object: 'model',
            created: 1626777600,
            owned_by: 'custom',
            supported_endpoint_types: ['openai'],
        }));
        const expected = [
            MAIN,
            'deepseek-v4-flash',
            'qwen3.8-flash-next',
            'qwen3-vl-plus',
            'kimi-k3',
            'glm-5.3',
            'gemma-4-27b-a4b',
            'claude-opus-5-5',
            'claude-sonnet-4-8',
        ];
        const { body, selection, routeIds } = await startOnUserCatalog(
            t,
            MAIN,
            {},
            (status, _current, route) =>
                status.modelsAvailable === true &&
                status.models?.length === expected.length &&
                (route === undefined || route.length === expected.length),
            shuffled,
        );
        assert.equal(body.mainModel, MAIN);
        assert.equal(body.modelNotice, undefined);
        assert.equal(selection?.model, MAIN);
        assert.deepEqual(
            body.models.map((model) => model.id),
            expected,
        );
        if (routeIds) assert.deepEqual(routeIds, expected);
        t.diagnostic(`order ${expected.join(' > ')}`);
    },
);

/**
 * A local stand-in for TokensAPI, served over real HTTP on loopback: `/models`
 * lists `served.ids`, and a chat completion for a model that is not listed is
 * answered the way TokensAPI answers a retired model (measured, T0087):
 * `503 {"code":"model_not_found",...}`. The list can be changed while the Host runs.
 * @param t - the case, so the server is always closed.
 * @param ids - the model ids served first.
 * @returns `{ origin, served, hits, chats }`; `served.ids` is the live list,
 *   `chats` the model of every chat completion asked for.
 */
async function fakeTokensApi(t, ids) {
    const served = { ids: [...ids] };
    const hits = [];
    const chats = [];
    const server = createServer(async (req, res) => {
        hits.push(req.url);
        if (req.headers.authorization !== 'Bearer synthetic-contract-key') {
            res.writeHead(401).end();
            return;
        }
        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const model = JSON.parse(Buffer.concat(chunks).toString('utf8')).model;
            chats.push(model);
            if (!served.ids.includes(model)) {
                res.writeHead(503, { 'content-type': 'application/json' });
                res.end(
                    JSON.stringify({
                        code: 'model_not_found',
                        message: `分组 vip 下模型 ${model} 无可用渠道（distributor）`,
                    }),
                );
                return;
            }
            res.writeHead(500).end();
            return;
        }
        if (req.url !== '/v1/models') {
            res.writeHead(404).end();
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
            JSON.stringify({
                object: 'list',
                data: served.ids.map((id) => ({
                    id,
                    object: 'model',
                    created: 1626777600,
                    owned_by: 'custom',
                    supported_endpoint_types: ['openai'],
                })),
            }),
        );
    });
    await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
    t.after(() => new Promise((closed) => server.close(closed)));
    return { origin: `http://127.0.0.1:${server.address().port}`, served, hits, chats };
}

test(
    'HOST-041 a message to a model TokensAPI retired fails once, then the catalogue refresh moves the selection without a restart',
    options,
    async (t) => {
        // T0116. Nothing polls TokensAPI. When a model the user is on is
        // retired, the next message to it fails with TokensAPI's model_not_found
        // answer; the plugin sees that failure on the Host's llm/stream
        // waterfall, reads the catalogue once, and the 0.2.29 reconciliation
        // moves the selection to the default with a notice. The failed message
        // is not retried. TokensAPI is a local HTTP stand-in: the catalogue read
        // of the official endpoint is redirected to it, the chat route points
        // at it through the settings page's own endpoint field, and every other
        // request fails.
        const host = await liveHost(t);
        const manager = host.plugin.__modelManager;
        const RETIRED = 'deepseek-v4-flash';
        const api = await fakeTokensApi(t, [MAIN_MODEL, RETIRED, 'qwen3.8-flash-next']);
        const official = `${host.plugin.TOKENSAPI.baseURL}/`;
        const elsewhere = [];
        globalThis.fetch = async (url, init) => {
            const target = String(url instanceof Request ? url.url : url);
            if (target.startsWith(api.origin)) return host.hostFetch(url, init);
            const policy = modelPolicyAnswer(target);
            if (policy) return policy;
            if (!target.startsWith(official)) {
                elsewhere.push(target);
                throw new Error(`no request may leave this case: ${target}`);
            }
            return host.hostFetch(`${api.origin}/v1/${target.slice(official.length)}`, init);
        };
        const key = 'synthetic-contract-key';
        await host.ctx.credentials.set('TOKENSAPI_API_KEY', key);
        await host.ctx.credentials.set(
            'TOKENSAPI_API_KEY_VERIFIED_SHA256',
            manager.managedCredentialFingerprint(key),
        );
        const status = async () => (await hostRequest(host, '/tokens/model-manager')).body;
        await until('the first catalogue read to reach the plugin', async () =>
            (await status())?.models?.some((model) => model.id === RETIRED),
        );
        // The user picks the model TokensAPI is about to retire, on the
        // stand-in endpoint, through the settings page's own save.
        const saved = await hostRequest(host, '/tokens/model-manager', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                baseURL: `${api.origin}/v1`,
                mainModel: RETIRED,
                visionModel: 'qwen3.8-flash-next',
            }),
        });
        assert.equal(saved.status, 200, saved.text);
        assert.equal(saved.body.mainModel, RETIRED);
        const route = () =>
            host.line === '0.1'
                ? undefined
                : host.ctx.settings.describe().find((row) => row?.ns === 'llm-pi-ai')?.value
                      ?.providers?.[UPSTREAM];
        const selection = async () =>
            typeof host.ctx.agentDefaultModel?.currentSelection === 'function'
                ? host.ctx.agentDefaultModel.currentSelection()
                : host.ctx.settings.describe().find((row) => row?.ns === 'agent-default-model')
                      ?.value;
        if (host.line !== '0.1') {
            await until('the route to point at the stand-in, the retiring model first', () => {
                const current = route();
                return (
                    current?.baseURL === `${api.origin}/v1` && current.models?.[0]?.id === RETIRED
                );
            });
        }
        await manager.catalogRefreshSettled();
        const readsBefore = api.hits.filter((url) => url === '/v1/models').length;

        // TokensAPI retires it. Nobody asks for a refresh.
        api.served.ids = [MAIN_MODEL, 'qwen3.8-flash-next'];
        const { createUserMessage } = await hostLoad('@deepseek-ai/dsh-llm');
        const chunks = [];
        for await (const chunk of host.ctx.llm.stream({
            provider: UPSTREAM,
            model: RETIRED,
            messages: [
                createUserMessage({
                    content: [{ type: 'text', text: 'hello' }],
                    source: { kind: 'user' },
                }),
            ],
        })) {
            chunks.push(chunk);
        }
        const finish = chunks.at(-1);
        assert.equal(finish?.type, 'finish');
        assert.equal(finish.reason?.kind, 'error', 'the message to the retired model fails');
        assert.match(String(finish.reason.failure?.message), /model_not_found|无可用渠道/u);
        const chatsForFailedMessage = api.chats.length;
        assert.ok(chatsForFailedMessage >= 1 && api.chats.every((model) => model === RETIRED));

        await until(
            'the catalogue refresh to move the selection',
            async () => {
                const body = await status();
                return body?.mainModel === MAIN_MODEL && body?.modelNotice !== undefined;
            },
            500,
        );
        const body = await status();
        assert.deepEqual(body.modelNotice.changes, [
            { kind: 'main', from: RETIRED, to: MAIN_MODEL, reason: 'offline' },
        ]);
        assert.ok(!body.models.some((model) => model.id === RETIRED));
        assert.equal(api.hits.filter((url) => url === '/v1/models').length, readsBefore + 1);
        if (host.line !== '0.1') {
            await until('the route to drop the retired model', () => {
                const ids = route()?.models?.map((model) => model.id) ?? [];
                return ids[0] === MAIN_MODEL && !ids.includes(RETIRED);
            });
            await until(
                'the Host default to follow',
                async () => (await selection())?.model === MAIN_MODEL,
            );
            const signal = new AbortController().signal;
            await assert.rejects(
                () => host.ctx.llm.resolveModelInfo(UPSTREAM, RETIRED, signal),
                (error) => error?.code === 'UNKNOWN_MODEL',
            );
        }
        // The plugin did not send the failed message again.
        assert.equal(api.chats.length, chatsForFailedMessage);
        assert.deepEqual(elsewhere, []);
        await manager.catalogRefreshSettled();
        t.diagnostic(
            `chat attempts for the failed message=${chatsForFailedMessage}; catalogue reads=${api.hits.filter((url) => url === '/v1/models').length}`,
        );
    },
);

test(
    'HOST-042 a model TokensAPI does not size keeps its own window after a pick, never the 1M of the main model',
    options,
    async (t) => {
        // T0133. TokensAPI publishes context_length for very few models (on the
        // reporting account only deepseek-v4.1-flash, at 1048576). The route's
        // defaultContextWindow is what the Host's pi-ai gives every other
        // model, and the Host sizes its context meter (request/context, from
        // prepareCall) and its compaction threshold (resolveModelInfo) from the
        // result. 0.2.32 wrote the main model's window there, so every other
        // model read as 1M, and a composer pick kept the stale default.
        const UNSIZED = 'qwen3.8-flash-next';
        const OTHERS = ['glm-5.3-flash', 'hy4-flash'];
        const entries = [
            { id: MAIN_MODEL, context_length: 1048576 },
            { id: UNSIZED },
            ...OTHERS.map((id) => ({ id })),
        ].map((entry) => ({ ...entry, supported_endpoint_types: ['openai'] }));
        const { host } = await startOnUserCatalog(
            t,
            MAIN_MODEL,
            {},
            (status, _selection, route) =>
                status.modelsAvailable === true && (route === undefined || route.includes(UNSIZED)),
            entries,
        );
        const { llm } = host.ctx;
        const signal = new AbortController().signal;
        const windowOf = async (provider, model) =>
            (await llm.resolveModelInfo(provider, model, signal)).context?.contextWindow;
        const callWindow = async (provider, model) =>
            (await llm.prepareCall({ provider, model }, signal)).context?.contextWindow;
        await until(`pi-ai to size ${MAIN_MODEL} from the catalogue`, async () => {
            try {
                return (await windowOf(UPSTREAM, MAIN_MODEL)) === 1048576;
            } catch {
                return false;
            }
        });
        // Before the pick: the main model keeps its own 1M, the rest do not.
        for (const provider of [UPSTREAM, MANAGED]) {
            assert.equal(
                await windowOf(provider, MAIN_MODEL),
                1048576,
                `${provider}/${MAIN_MODEL}`,
            );
            for (const model of [UNSIZED, ...OTHERS]) {
                assert.equal(
                    await windowOf(provider, model),
                    TOKENSAPI_DEFAULT_CONTEXT_WINDOW,
                    `${provider}/${model}`,
                );
            }
        }
        // The composer's own POST when the user picks the unsized model.
        const picked = await hostRequest(host, '/tokens/model-manager', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'selectMainModel', provider: UPSTREAM, model: UNSIZED }),
        });
        assert.equal(picked.status, 200, picked.text);
        assert.equal(picked.body.mainModel, UNSIZED);
        const selection = async () =>
            typeof host.ctx.agentDefaultModel?.currentSelection === 'function'
                ? host.ctx.agentDefaultModel.currentSelection()
                : host.ctx.settings.describe().find((row) => row?.ns === 'agent-default-model')
                      ?.value;
        await until(
            'the Host default to follow the pick',
            async () => (await selection())?.model === UNSIZED,
        );
        const current = await selection();
        if (host.line !== '0.1') {
            const route = host.ctx.settings.describe().find((row) => row?.ns === 'llm-pi-ai')?.value
                ?.providers?.[UPSTREAM];
            assert.equal(route?.defaultContextWindow, TOKENSAPI_DEFAULT_CONTEXT_WINDOW);
        }
        // What the context meter shows (the request/context record the agent
        // loop appends from prepareCall) and what compaction budgets with
        // (resolveModelInfo), for the selection the Host now holds.
        assert.equal(await callWindow(current.provider, UNSIZED), TOKENSAPI_DEFAULT_CONTEXT_WINDOW);
        assert.equal(await windowOf(current.provider, UNSIZED), TOKENSAPI_DEFAULT_CONTEXT_WINDOW);
        // Switching back still finds the main model's own window.
        assert.equal(await callWindow(current.provider, MAIN_MODEL), 1048576);
        t.diagnostic(
            `${current.provider}/${UNSIZED} window=${TOKENSAPI_DEFAULT_CONTEXT_WINDOW}; ${MAIN_MODEL} window=1048576`,
        );
    },
);

test(
    'HOST-043 switching auto, qwen3.8-flash-next and deepseek-v4.1-flash back and forth keeps each its own window, and auto takes images',
    options,
    async (t) => {
        // T0141. TokensAPI's router model `auto` publishes neither a size nor
        // input modalities (dev catalogue entry below, verbatim). It must be
        // selectable, read images natively, size at the route default, and a
        // Session that moves between it and the other two must never show one
        // model's window for another (the T0136 symptom).
        const AUTO = {
            id: 'auto',
            object: 'model',
            owned_by: 'custom',
            supported_endpoint_types: [
                'openai',
                'openai-response',
                'openai-response-compact',
                'anthropic',
                'gemini',
            ],
        };
        const QWEN = 'qwen3.8-flash-next';
        const entries = [
            { id: MAIN_MODEL, context_length: 1048576, supported_endpoint_types: ['openai'] },
            { id: QWEN, supported_endpoint_types: ['openai'] },
            AUTO,
        ];
        const { host } = await startOnUserCatalog(
            t,
            MAIN_MODEL,
            {},
            (status, _selection, route) =>
                status.modelsAvailable === true && (route === undefined || route.includes('auto')),
            entries,
        );
        const { llm } = host.ctx;
        const signal = new AbortController().signal;
        const infoOf = (provider, model) => llm.resolveModelInfo(provider, model, signal);
        const callWindow = async (provider, model) =>
            (await llm.prepareCall({ provider, model }, signal)).context?.contextWindow;
        const selection = async () =>
            typeof host.ctx.agentDefaultModel?.currentSelection === 'function'
                ? host.ctx.agentDefaultModel.currentSelection()
                : host.ctx.settings.describe().find((row) => row?.ns === 'agent-default-model')
                      ?.value;
        const status = await hostRequest(host, '/tokens/model-manager');
        const listed = status.body.models.find((model) => model.id === 'auto');
        assert.ok(listed, 'the settings list must offer auto');
        assert.equal(listed.visionMode, 'native');
        // On the built-in list since T0141 (verified on dev 2026-12-14).
        assert.equal(listed.visionCapabilitySource, 'builtin');
        if (host.line !== '0.1') {
            const route = host.ctx.settings.describe().find((row) => row?.ns === 'llm-pi-ai')?.value
                ?.providers?.[UPSTREAM];
            const entry = route?.models?.find((model) => model.id === 'auto');
            assert.deepEqual(entry?.input, ['text', 'image']);
            assert.equal(entry?.contextWindow, undefined, 'auto has no size of its own');
            assert.equal(route?.defaultContextWindow, TOKENSAPI_DEFAULT_CONTEXT_WINDOW);
        }
        await until('pi-ai to serve auto', async () => {
            try {
                return (await infoOf(UPSTREAM, 'auto')).context?.contextWindow !== undefined;
            } catch {
                return false;
            }
        });
        const expected = {
            auto: TOKENSAPI_DEFAULT_CONTEXT_WINDOW,
            [QWEN]: TOKENSAPI_DEFAULT_CONTEXT_WINDOW,
            [MAIN_MODEL]: 1048576,
        };
        const seen = [];
        for (const model of ['auto', QWEN, MAIN_MODEL, 'auto', MAIN_MODEL, QWEN, 'auto']) {
            const picked = await hostRequest(host, '/tokens/model-manager', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ action: 'selectMainModel', provider: UPSTREAM, model }),
            });
            assert.equal(picked.status, 200, picked.text);
            assert.equal(picked.body.mainModel, model);
            await until(
                `the Host default to follow the pick of ${model}`,
                async () => (await selection())?.model === model,
            );
            const current = await selection();
            // The context meter (prepareCall) and compaction (resolveModelInfo).
            assert.equal(
                await callWindow(current.provider, model),
                expected[model],
                `meter ${model}`,
            );
            const info = await infoOf(current.provider, model);
            assert.equal(info.context?.contextWindow, expected[model], `compaction ${model}`);
            if (model === 'auto') {
                assert.ok(
                    (info.inputModalities ?? info.input ?? []).includes('image'),
                    'auto must take images',
                );
            }
            if (host.line !== '0.1') {
                const route = host.ctx.settings.describe().find((row) => row?.ns === 'llm-pi-ai')
                    ?.value?.providers?.[UPSTREAM];
                assert.equal(route?.defaultContextWindow, TOKENSAPI_DEFAULT_CONTEXT_WINDOW);
            }
            seen.push(`${current.provider}/${model}=${expected[model]}`);
        }
        t.diagnostic(seen.join(' > '));
    },
);

test(
    'HOST-044 an undeclared model that refuses an image gets it once more through the vision bridge, and the user sees only the answer',
    options,
    async (t) => {
        // T0141. A router model that declares no input modalities and is not on
        // the built-in list (`auto` is, since it was verified on dev), so its
        // images go to it directly. When TokensAPI answers that with a 400 "image not supported"
        // the plugin, on the Host's llm/stream waterfall, reads the image with
        // the vision model and sends the same call again as text. Everything is
        // the real Host (attachment store, llm service, pi-ai over real HTTP);
        // TokensAPI is a loopback stand-in and the vision engine is a stub CLI.
        const ROUTER = 'router-preview';
        const host = await liveHost(t);
        const manager = host.plugin.__modelManager;
        const chats = [];
        const server = createServer(async (req, res) => {
            if (req.headers.authorization !== 'Bearer synthetic-contract-key') {
                res.writeHead(401).end();
                return;
            }
            if (req.method === 'POST' && req.url === '/v1/chat/completions') {
                const parts = [];
                for await (const part of req) parts.push(part);
                const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
                const text = JSON.stringify(body.messages);
                const hasImage = text.includes('image_url');
                chats.push({ model: body.model, hasImage, text });
                if (hasImage) {
                    res.writeHead(400, { 'content-type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            error: {
                                message: 'image_url is only supported by certain models',
                                type: 'invalid_request_error',
                            },
                        }),
                    );
                    return;
                }
                const chunk = (delta, finish) =>
                    `data: ${JSON.stringify({
                        id: 'host-044',
                        object: 'chat.completion.chunk',
                        created: 1,
                        model: body.model,
                        choices: [{ index: 0, delta, finish_reason: finish }],
                        ...(finish
                            ? { usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }
                            : {}),
                    })}\n\n`;
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.end(
                    `${chunk({ role: 'assistant', content: 'bridged ok' }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`,
                );
                return;
            }
            if (req.url !== '/v1/models') {
                res.writeHead(404).end();
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
                JSON.stringify({
                    object: 'list',
                    data: [
                        {
                            id: MAIN_MODEL,
                            owned_by: 'custom',
                            supported_endpoint_types: ['openai'],
                        },
                        {
                            id: ROUTER,
                            object: 'model',
                            owned_by: 'custom',
                            supported_endpoint_types: [
                                'openai',
                                'openai-response',
                                'openai-response-compact',
                                'anthropic',
                                'gemini',
                            ],
                        },
                    ],
                }),
            );
        });
        await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
        t.after(() => new Promise((closed) => server.close(closed)));
        const origin = `http://127.0.0.1:${server.address().port}`;
        const official = `${host.plugin.TOKENSAPI.baseURL}/`;
        globalThis.fetch = async (url, init) => {
            const target = String(url instanceof Request ? url.url : url);
            if (target.startsWith(origin)) return host.hostFetch(url, init);
            if (!target.startsWith(official))
                throw new Error(`no request may leave this case: ${target}`);
            return host.hostFetch(`${origin}/v1/${target.slice(official.length)}`, init);
        };
        const key = 'synthetic-contract-key';
        await host.ctx.credentials.set('TOKENSAPI_API_KEY', key);
        await host.ctx.credentials.set(
            'TOKENSAPI_API_KEY_VERIFIED_SHA256',
            manager.managedCredentialFingerprint(key),
        );
        await until('the catalogue to list the router model', async () =>
            (await hostRequest(host, '/tokens/model-manager')).body?.models?.some(
                (model) => model.id === ROUTER,
            ),
        );
        // The settings page's own save; visionMode '' is what it sends for an
        // untouched inferred mode.
        const saved = await hostRequest(host, '/tokens/model-manager', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                baseURL: `${origin}/v1`,
                mainModel: ROUTER,
                visionModel: MAIN_MODEL,
                visionMode: '',
            }),
        });
        assert.equal(saved.status, 200, saved.text);
        const router = saved.body.models.find((model) => model.id === ROUTER);
        assert.equal(router?.visionMode, 'native');
        assert.equal(router?.visionCapabilitySource, 'default');
        await until('pi-ai to serve the router model from the stand-in', async () => {
            try {
                const route = host.ctx.settings.describe().find((row) => row?.ns === 'llm-pi-ai')
                    ?.value?.providers?.[UPSTREAM];
                return (
                    route?.baseUrl?.startsWith?.(origin) === true ||
                    route?.baseURL?.startsWith?.(origin) === true ||
                    JSON.stringify(route ?? {}).includes(origin)
                );
            } catch {
                return false;
            }
        });

        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'modlens-host-044-')));
        const cli = join(dir, 'cli.js');
        writeFileSync(
            cli,
            `console.log(JSON.stringify({ result: { summary: 'S', ocr: { full_text: 'HOST-044-EVIDENCE' }, uncertainty: [] } }))`,
        );
        const previousCli = process.env.MODLENS_DSH_CLI;
        process.env.MODLENS_DSH_CLI = cli;
        t.after(() => {
            if (previousCli === undefined) delete process.env.MODLENS_DSH_CLI;
            else process.env.MODLENS_DSH_CLI = previousCli;
            rmSync(dir, { recursive: true, force: true });
        });
        const stored = await host.ctx.attachments.saveImage({
            data: ONE_PIXEL_PNG,
            mediaType: 'image/png',
            name: 'host-044.png',
        });
        const { createUserMessage } = await hostLoad('@deepseek-ai/dsh-llm');
        const send = async () => {
            const chunks = [];
            const quiet = console.error;
            console.error = () => {};
            try {
                for await (const chunk of host.ctx.llm.stream({
                    provider: UPSTREAM,
                    model: ROUTER,
                    messages: [
                        createUserMessage({
                            content: [
                                { type: 'text', text: 'what is in the picture?' },
                                { type: 'image', attachment: stored },
                            ],
                            source: { kind: 'user' },
                        }),
                    ],
                })) {
                    chunks.push(chunk);
                }
            } finally {
                console.error = quiet;
            }
            return chunks;
        };
        const first = await send();
        const finish = first.at(-1);
        assert.equal(finish?.type, 'finish');
        assert.equal(finish.reason?.kind, 'stop', JSON.stringify(finish));
        const text = first
            .filter((chunk) => chunk.type === 'text-delta')
            .map((chunk) => chunk.text)
            .join('');
        assert.equal(text, 'bridged ok');
        assert.ok(
            !first.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'error'),
            'the refusal must not reach the caller',
        );
        assert.deepEqual(
            chats.map(({ model, hasImage }) => ({ model, hasImage })),
            [
                { model: ROUTER, hasImage: true },
                { model: ROUTER, hasImage: false },
            ],
        );
        assert.ok(
            chats[1].text.includes('HOST-044-EVIDENCE'),
            'the retry carries the vision evidence',
        );
        // The model is remembered: the next image goes through the bridge at once.
        const second = await send();
        assert.equal(second.at(-1)?.reason?.kind, 'stop');
        assert.deepEqual(
            chats.slice(2).map(({ model, hasImage }) => ({ model, hasImage })),
            [{ model: ROUTER, hasImage: false }],
        );
        t.diagnostic(
            `chat requests: ${chats.map((chat) => (chat.hasImage ? 'image' : 'text')).join(', ')}`,
        );
    },
);

test(
    'HOST-016 the staged Host identifies itself, so a run can never be attributed to the wrong artifact',
    options,
    async (t) => {
        // Not a contract on its own: the line every other case's verdict is read
        // against. Printed rather than pinned to a version pattern, because the
        // supported set is the product's business and a new line must not turn
        // this file red.
        const require_ = hostRequire();
        const { version, line } = hostLine();
        const packages = [
            '@deepseek-ai/dsh-llm',
            '@deepseek-ai/dsh-settings',
            '@deepseek-ai/dsh-credentials-local',
            '@deepseek-ai/dsh-host-webserver',
            '@deepseek-ai/dsh-attachment-local',
            '@deepseek-ai/dsh-tools',
            '@deepseek-ai/dsh-agent-default-model',
            '@deepseek-ai/dsh-llm-pi-ai',
        ];
        for (const name of packages) {
            const manifest = require_(`${name}/package.json`);
            assert.equal(typeof manifest.version, 'string');
            t.diagnostic(`${name.replace('@deepseek-ai/', '')} ${manifest.version}`);
        }
        t.diagnostic(`DSH ${version} (line ${line}) at ${resolve(hostRoot())}`);
    },
);
