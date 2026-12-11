// Regenerate with Bun from the extracted, pinned npm tarball, not a Git checkout.
import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import { resolve, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const root = resolve(process.argv[2] ?? ".slim/quota-021/registry/package");
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
if (pkg.name !== "@slkiser/opencode-quota" || pkg.version !== "6.3.0")
  throw Error("Expected @slkiser/opencode-quota@6.3.0");
const dist = join(root, "dist");
const out = resolve("vendor/quota");
const upstream = async (path) => readFile(join(dist, path), "utf8");
const { QUOTA_PROVIDER_REGISTRATION_SOURCE: registration } = await import(
  pathToFileURL(join(dist, "lib/provider-registration.js"))
);
const parse = (text) => ts.createSourceFile("input.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function editFunctions(source, bodies) {
  const edits = [];
  const pending = new Set(Object.keys(bodies));
  for (const fn of parse(source).statements) {
    if (ts.isFunctionDeclaration(fn) && pending.delete(fn.name.text))
      edits.push([fn.body.getStart(), fn.body.end, `{${bodies[fn.name.text]}}`]);
  }
  if (pending.size) throw Error("Missing pinned functions: " + [...pending]);
  for (const [start, end, text] of edits.reverse()) source = source.slice(0, start) + text + source.slice(end);
  return source;
}
function fetchOnly(source) {
  const edits = [];
  function visit(node) {
    if (ts.isObjectLiteralExpression(node) && node.properties.some((p) => p.name?.getText() === "fetch")) {
      const keep = node.properties.filter((p) => ["id", "fetch"].includes(p.name?.getText()));
      edits.push([node.getStart(), node.end, `{${keep.map((p) => p.getText()).join(",")}}`]);
      return;
    }
    node.forEachChild(visit);
  }
  visit(parse(source));
  for (const [s, e, t] of edits.reverse()) source = source.slice(0, s) + t + source.slice(e);
  return source;
}

// Replace the upstream application's host services. All references to `host` are
// lexical, bound by createEngine below. No monkey-patched process globals.
async function adapt(path, source) {
  switch (path) {
    case "providers/registry.js":
      return source + `\nexport { validateQuotaProviders } from '../lib/quota-providers.js';`;
    case "lib/opencode-auth.js":
      return editFunctions(source, {
        readCredentialRows: "return host.readRows(integrationIds, options);",
        readActiveCredentialRowsCached: "return host.readRows(params.integrationIds, {...params, firstOnly:true});",
        getCredentialDatabasePaths: "return [];",
      });
    case "lib/opencode-config-files.js":
      return "export const existingOpenCodeConfigFiles=()=>[], readOpenCodeConfigs=async()=>[];";
    case "lib/opencode-storage.js":
      return 'export const iterCompletedAssistantMessages=({completedSinceMs,completedUntilMs})=>host.meter(completedSinceMs,completedUntilMs,"completed"), iterAssistantMessages=({sinceMs,untilMs})=>host.meter(sinceMs,untilMs,"created");';
    case "lib/resolved-auth-identity.js":
      return "export const deriveResolvedAuthIdentity=()=>null, composeResolvedAuthIdentities=()=>null, loginListIdentity=()=>null;";
    case "lib/modelsdev-pricing.js":
      return (
        `import snapshot from '../data/modelsdev-pricing.min.json'; const activeList=()=>({snapshot}); export const activePriceList=()=>({selection:'bundled',source:'bundled',meta:snapshot._meta});\n` +
        source.slice(source.indexOf("export function lookupCost"), source.indexOf("export function __resetPricing"))
      );
    case "lib/api-key-resolver.js":
      return editFunctions(source, {
        resolveApiKeyFromEnvAndConfig:
          "for(const name of spec.envVars){const key=host.env[name]?.trim(); if(key)return {key,source:`env:${name}`};} return null;",
        getApiKeyCheckedPaths: "return [];",
        readProviderConfigString: "return undefined;",
      });
    case "lib/http.js":
      return source.replace("options.fetchFn ?? globalThis.fetch", "host.fetch");
    case "lib/copilot.js":
      return editFunctions(source, {
        readQuotaConfigWithMeta: `const checkedPaths=[];
      if(!host.copilot)return {state:'absent',checkedPaths};
      const result=validateQuotaConfig(host.copilot);
      return 'error' in result ? {state:'invalid',checkedPaths,error:'Check trusted billing configuration'} :
        {state:'valid',checkedPaths,config:result.config,tokenKind:classifyPatTokenKind(result.config.token)};`,
      });
    case "lib/mimo-config.js":
      return editFunctions(source, {
        getConfigPath: 'return "";',
        resolveMimoConfig:
          'const raw=host.env[MIMO_COOKIE_ENV];return raw===undefined ? {state:"none"} : resolveCookie(raw,"env");',
      });
    case "lib/anthropic-console.js":
      return source.replaceAll("process.env", "host.env");
    case "lib/google-oauth-quota.js":
      return editFunctions(source, {
        // The integration API owns refresh. Never read companion packages, login pools or caches.
        readGoogleLogins:
          'return {rows:await readCredentialRows(flavor.authKeys,{methods:["oauth"]}),configuredProjectId:await resolveGoogleConfiguredProjectId(flavor,directory)};',
        queryGoogleQuota: `const login=readOAuthLogin(options.login); if(login?.state!=="signed-in" || !login.accessToken)return {success:false,error:"Login unavailable"};
        const f=login.fields; const [,packed,managed]=(login.refreshToken??'').split('|');
        const project=f.managedProjectId||f.quotaProjectId||managed||f.projectId||f.projectID||packed||await resolveGoogleConfiguredProjectId(flavor,options.directory);
        if(!project)return {success:false,error:"Project unavailable"};
        const payload=await retrieveQuota(flavor,login.accessToken,project,options.requestTimeoutMs);
        return {success:true,buckets:flavor.toBuckets(payload,{sourceKey:options.login.integrationId,projectId:project})};`,
      });
    case "lib/google-token-cache.js":
      return "export const createGoogleTokenCache=()=>null,makeAccountCacheKey=()=>null;";
    case "lib/google-companion-credentials.js":
      return 'export const agyCompanion={inspect:()=>({state:"unused"})},geminiCliCompanion=agyCompanion;';
    case "lib/cursor-detection.js":
      return 'export const CURSOR_CANONICAL_PLUGIN_PACKAGE="",inspectCursorAuthPresence=()=>({state:"unused",presentPaths:[],candidatePaths:[]}),inspectCursorOpenCodeIntegration=()=>({matchedPaths:[],checkedPaths:[]});';
    case "lib/alibaba.js":
      return editFunctions(source, {
        resolveAlibabaTokenPlanInvocation: `if(!host.cli) throw Error('CLI not enabled'); return {ok:true,file:host.cli.file,prefixArgs:[],cwd:host.cli.cwd,env:host.cli.env,spawn:runAlibabaTokenPlanProcess};`,
      })
        .replace("child = spawn(request.file", "host.signal.throwIfAborted(); child = spawn(request.file")
        .replace(
          "const collectStdout =",
          'host.signal.addEventListener("abort", stop, {once:true}); const collectStdout =',
        )
        .replace("clearTimeout(timeout);", 'host.signal.removeEventListener("abort",stop); clearTimeout(timeout);');
    case "providers/anthropic.js":
      return fetchOnly(source)
        .replace("if (logins.length === 0)", "if (logins.length === 0 && ctx.config.anthropicBinaryPath)")
        .replace("if (rejected) {", "if (false) {");
    case "lib/anthropic.js":
      return (
        `import {runAlibabaTokenPlanProcess} from './alibaba.js';\n` +
        editFunctions(source.replace("(globalThis[ANTHROPIC_OAUTH_PROBE_STATE] ??= {", "({"), {
          buildClaudeCommandInvocation: 'return {file:binaryPath,args,display:"Claude CLI"};',
          readClaudeOAuthAccessToken: 'return {state:"unavailable"};',
          claudeInstallFolderCandidates: "return [];",
          runCommand: `if(!host.cli || file!==host.cli.file)throw Error('CLI not enabled');
        const r=await runAlibabaTokenPlanProcess({file,args,cwd:host.cli.cwd,env:host.cli.env,timeoutMs:3000,stdoutLimitBytes:262144,stderrLimitBytes:16384,killGraceMs:250});
        return {...r,code:r.complete ? 0 : r.code,stdout:r.stdout.toString('utf8'),stderr:r.stderr.toString('utf8')};`,
        })
      );
    default:
      return path.startsWith("providers/") ? fetchOnly(source) : source;
  }
}
const result = await Bun.build({
  entrypoints: [join(dist, "providers/registry.js")],
  target: "node",
  format: "esm",
  plugins: [
    {
      name: "tokpulse-host",
      setup(build) {
        build.onLoad({ filter: /\.js$/ }, async ({ path }) => ({
          loader: "js",
          contents: await adapt(relative(dist, path), await readFile(path, "utf8")),
        }));
      },
    },
  ],
});
if (!result.success) throw new AggregateError(result.logs, "Provider bundle failed");
let body = (await result.outputs[0].text()).replaceAll(relative(process.cwd(), dist) + "/", "upstream/");
const imports = [];
const edits = [];
for (const node of parse(body).statements) {
  if (ts.isImportDeclaration(node)) {
    imports.push(node.getText());
    edits.push([node.getStart(), node.end]);
  }
  if (ts.isExportDeclaration(node)) edits.push([node.getStart(), node.end]);
}
for (const [s, e] of edits.reverse()) body = body.slice(0, s) + body.slice(e);
await mkdir(out, { recursive: true });
await copyFile(join(root, "LICENSE"), join(out, "LICENSE"));
await writeFile(
  join(out, "engine.js"),
  `// Generated by scripts/build-quota-vendor.mjs. @slkiser/opencode-quota 6.3.0, MIT (./LICENSE).\n${imports.join("\n")}\nexport function createEngine(host){\n${body}\nreturn {providers:getProviders(),validate:validateQuotaProviders};\n}\n`,
);
await writeFile(
  join(out, "catalog.js"),
  "// Generated from @slkiser/opencode-quota 6.3.0, MIT.\nexport default " +
    JSON.stringify(
      registration.map(({ id, label, runtimeIds, apiKey }) => ({
        id,
        label,
        ids: [...new Set([...runtimeIds, ...(apiKey?.authKeys ?? apiKey?.providerKeys ?? [])])],
        authIds: apiKey?.authKeys ?? apiKey?.providerKeys,
        env: apiKey?.envVars ?? [],
      })),
      null,
      2,
    ) +
    ";\n",
);
