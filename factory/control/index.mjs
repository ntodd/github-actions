import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readClient } from "../lib/github.mjs";
import { writeClient } from "../lib/github-write.mjs";
import { actionsClient } from "../lib/actions.mjs";
import { githubData, stateStore } from "../lib/store.mjs";
import { loadConfig, withFactoryApp } from "../lib/config.mjs";
import { recordFactoryApp } from "../lib/protocol.mjs";
import { verifyEntry, controllerWakeup, OffDefaultBase } from "../lib/entry.mjs";
import { inspectFactoryApp } from "../lib/app-inspection.mjs";
import { runMigration, verifyMigrationEntry } from "../lib/migration.mjs";
import { parseRequest, claimOperation, runController } from "../lib/controller.mjs";
import { cleanPublisher } from "../lib/publisher.mjs";
import { surfaceService } from "../lib/surfaces.mjs";
import { restartService } from "../lib/restart.mjs";
import { continueService } from "../lib/continue.mjs";
import { mentionRouter } from "../lib/router.mjs";
import { assertRuntimeIsolation } from "../lib/runtime-guard.mjs";
import { installationToken, appSlug } from "../../agent-ready/lib/app-token.mjs";
import { main, setOutput, summary, mask } from "../../agent-ready/lib/action.mjs";

main(async () => {
  const env = process.env, repo = env.GITHUB_REPOSITORY, apiUrl = env.GITHUB_API_URL;
  const attachmentToken = env.AGENT_ATTACH_TOKEN;
  if (attachmentToken) { mask(attachmentToken); delete env.AGENT_ATTACH_TOKEN; }
  let api = readClient({ token: env.GITHUB_TOKEN, repo, apiUrl });
  const context = { ...await loadConfig(api), repo };
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  try { await verifyEntry({ api, env, context, event }); }
  catch (error) { if (error instanceof OffDefaultBase) { summary(error.message); return; } throw error; }
  const request = parseRequest(env.FACTORY_REQUEST);
  if (!controllerWakeup(env.GITHUB_EVENT_NAME, event)) { summary("Factory controller completion: no worker wake-up."); return; }
  const run = { id: env.GITHUB_RUN_ID, attempt: Number(env.GITHUB_RUN_ATTEMPT) };
  const dryRun = env.FACTORY_DRY_RUN === "true";
  if (request.kind === "inspect") {
    try {
      const report = await inspectFactoryApp({ api, env, context });
      writeFileSync(join(env.RUNNER_TEMP, "factory-app-inspection.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      setOutput("inspection", "true");
      summary(`Factory App inspection (public metadata)\n\n${JSON.stringify(report, null, 2)}`);
    } finally { delete env.FACTORY_APP_PRIVATE_KEY; }
    return;
  }
  // Bootstrap can install the reviewed read-only caller before state exists.
  // Missing state never becomes permission to initialize or admit work.
  const readStore = stateStore({ repositoryId: context.repositoryId, git: githubData({ token: env.GITHUB_TOKEN, repo, apiUrl }) });
  let initial;
  try { initial = (await readStore.load()).state; }
  catch (error) {
    if (dryRun && error.code === "corrupt" && error.message.startsWith("factory-state is missing")) {
      summary("Factory setup is incomplete: factory-state is missing. Inspect the App, then run administrator setup to initialize and protect state."); return;
    }
    throw error;
  }
  // Inspect provenance/ownership with a read token before minting write access.
  if (env.GITHUB_EVENT_NAME === "workflow_run" && event.workflow_run?.path === ".github/workflows/factory.yml"
    && !Object.values(initial.operations).some((op) => op.owner?.id === String(event.workflow_run.id))) {
    summary("Factory controller completion: no worker operation to collect."); return;
  }
  const assertRuntime = () => assertRuntimeIsolation(api);
  // Migration is a separate manual cutover; its default plan never mints write
  // access. Explicit application changes records only, including on the
  // read-only caller installed before activation.
  if (request.kind === "migrate") await verifyMigrationEntry({ api, env, context });
  const mutating = request.kind === "migrate" ? request.apply === true : !dryRun;
  if (mutating) await assertRuntime(); // Before minting an App write token.
  let token = env.GITHUB_TOKEN, appLogin;
  if (mutating) {
    const key = env.FACTORY_APP_PRIVATE_KEY;
    if (!key) throw new Error("The clean controller requires its App credential");
    const app = { appId: env.FACTORY_APP_ID, privateKey: key, repo, apiUrl };
    const installation = await installationToken({ ...app, permissions: request.kind === "migrate" ? { contents: "write" }
      : { contents: "write", issues: "write", pull_requests: "write", actions: "write", checks: "read", statuses: "read" } });
    token = installation.token; mask(token);
    appLogin = `${await appSlug(app)}[bot]`;
    delete env.FACTORY_APP_PRIVATE_KEY;
    // Provenance and legacy isolation were checked with the job's read token.
    // Use the already-authorized installation for the bulk runtime API reads.
    if (request.kind !== "migrate") api = readClient({ token, repo, apiUrl });
  }
  const store = stateStore({ repositoryId: context.repositoryId, git: githubData({ token, repo, apiUrl }) });
  const { state } = await store.load();
  if (!state.factoryApp) throw new Error("Factory App identity is missing from protected state; rerun factory setup before enabling work");
  if (mutating) recordFactoryApp(state, { id: String(env.FACTORY_APP_ID), login: appLogin.toLowerCase() });
  api.factoryAppLogin = state.factoryApp.login;
  context.config = withFactoryApp(context.config, state.factoryApp.login);
  if (request.kind === "migrate") {
    delete env.FACTORY_APP_PRIVATE_KEY;
    const result = await runMigration({ api, store, env, context, request, assertRuntime,
      ...(mutating ? { activeApp: { id: String(env.FACTORY_APP_ID), login: appLogin.toLowerCase() } } : {}) });
    summary(`Factory migration\n\n${JSON.stringify(result, null, 2)}`);
    return;
  }
  if (request.kind === "worker") {
    if (dryRun) throw new Error("A read-only controller cannot claim a worker");
    const claimed = await claimOperation({ api, store, repo, itemKey: request.item, operationId: request.operation, run, context });
    setOutput("worker", claimed.claimed);
    if (!claimed.claimed) return;
    const op = claimed.operation, config = claimed.config;
    for (const [name, value] of Object.entries({ item: request.item, operation: op.id, mode: op.mode,
      head: op.target.head ?? op.base.sha, tooling: op.toolingSha, runner: config.runner,
      timeout: config.timeouts.workerMinutes, model: config.worker.model, effort: config.effort,
      config_repository: config.worker.claudeConfig.repository, config_ref: config.worker.claudeConfig.ref,
      config_path: config.worker.claudeConfig.path, anthropic_base_url: config.worker.anthropicBaseUrl,
      anthropic_opus_model: config.worker.anthropicModels.opus, anthropic_sonnet_model: config.worker.anthropicModels.sonnet,
      anthropic_haiku_model: config.worker.anthropicModels.haiku })) setOutput(name, value);
    return;
  }
  const write = writeClient({ token, repo, apiUrl }), actions = actionsClient({ token: env.GITHUB_TOKEN, repo, apiUrl });
  const surfaces = dryRun ? null : surfaceService({ api, write, store, repo, appLogin, run, assertRuntime });
  const result = await runController({ api, write, store, actions, repo, toolingSha: env.FACTORY_TOOLING_SHA, run, dryRun,
    surfaces, assertRuntime,
    route: mentionRouter({ apiKey: env.OPENAI_API_KEY }),
    restart: dryRun ? null : restartService({ api, store, effects: surfaces, appLogin }),
    continueIssue: dryRun ? null : continueService({ api, store, effects: surfaces }),
    target: request.target ?? event.issue?.number ?? event.pull_request?.number ?? null,
    publish: cleanPublisher({ api, write, store, actions, repo, readToken: env.GITHUB_TOKEN, writeToken: token,
      appLogin, serverUrl: env.GITHUB_SERVER_URL, assertRuntime, attachmentToken }),
  });
  console.log(JSON.stringify(result, null, 2));
  summary(`Factory ${dryRun ? "read-only plan" : "controller pass"}\n\n${JSON.stringify(result, null, 2)}`);
});
