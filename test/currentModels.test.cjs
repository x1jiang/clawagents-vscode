const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { buildSync } = require("esbuild");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-astra-"));
function load(name) {
  const outfile = path.join(dir, `${name}.cjs`);
  buildSync({ entryPoints: [path.join(__dirname, "../webview/src", `${name}.ts`)], outfile, bundle:true, platform:"node", format:"cjs", logLevel:"silent" });
  return require(outfile);
}
const catalog = load("providerCatalog");
const selection = load("modelSelection");
const pricing = load("pricing");
const context = load("contextWindow");
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
test("Newest tool-capable models appear offline", () => {
 const models = id => catalog.FALLBACK_PROVIDERS.find(p=>p.id===id).models.map(m=>m.id);
 for (const m of ["claude-fable-5-1","claude-opus-5-5","claude-sonnet-5-5","claude-haiku-5-5","claude-opus-5","claude-sonnet-5"]) assert(models("anthropic").includes(m));
 assert(models("gemini").includes("gemini-4-argon"));
 for (const m of ["us.anthropic.claude-opus-5-5","us.anthropic.claude-sonnet-5-5","us.anthropic.claude-haiku-5-5","global.anthropic.claude-haiku-5-5"]) assert(models("bedrock").includes(m));
 for (const m of ["anthropic.claude-opus-5-5","anthropic.claude-sonnet-5-5","anthropic.claude-haiku-5-5"]) assert(catalog.MANTLE_FALLBACK_MODELS.some(row=>row.id===m));
 assert(models("xai").includes("grok-4.6"));
});
test("Reasoning controls match current provider capabilities", () => {
 for(const m of ["claude-fable-5-1","claude-opus-5-5","claude-sonnet-5-5","claude-haiku-5-5","us.anthropic.claude-haiku-5-5","au.anthropic.claude-haiku-5-5","claude-opus-5","anthropic.claude-sonnet-5"]){
  assert(selection.modelSupportsEffort(m));
  assert.deepEqual(selection.effortOptionsForModel(m).map(o=>o.value),["low","medium","high","xhigh","max"]);
 }
 assert(selection.modelSupportsEffort("grok-4.6"));
 assert.deepEqual(selection.effortOptionsForModel("grok-4.6").map(o=>o.value),["low","medium","high","xhigh"]);
 for (const m of ["gemini-4-argon","gemini-3.8-flash"]) {
  assert(selection.modelSupportsEffort(m));
  assert.deepEqual(selection.effortOptionsForModel(m).map(o=>o.value),["low","medium","high"]);
 }
});
test("Context and price estimates use current cards",()=>{
 assert.equal(context.contextWindowFor("grok-4.6"),500000);
 assert.equal(context.contextWindowFor("gemini-4-argon"),1048576);
 assert.equal(context.contextWindowFor("gemini-3.8-flash"),1048576);
 for(const m of ["claude-opus-5-5","claude-sonnet-5-5","claude-haiku-5-5","us.anthropic.claude-haiku-5-5","au.anthropic.claude-haiku-5-5"]) assert.equal(context.contextWindowFor(m),1000000);
 for(const m of ["gpt-5.4","gpt-5.5"]) assert.equal(context.contextWindowFor(m),1050000);
 assert.equal(context.contextWindowFor("gpt-5.4-mini"),400000);
 assert.equal(pricing.estimateCostUsd("claude-fable-5-1",100000,10000),1.5);
 assert(Math.abs(pricing.estimateCostUsd("claude-opus-5-5",100000,10000)-.6)<1e-12);
 assert(Math.abs(pricing.estimateCostUsd("claude-sonnet-5-5",100000,10000)-.3)<1e-12);
 assert(Math.abs(pricing.estimateCostUsd("claude-haiku-5-5",100000,10000)-.015)<1e-12);
 assert(Math.abs(pricing.estimateCostUsd("claude-haiku-5-5",200000,10000)-.125)<1e-12);
 assert(Math.abs(pricing.estimateCostUsd("gemini-4-argon",100000,10000)-.6)<1e-12);
 assert.equal(pricing.estimateCostUsd("grok-4.6",100000,10000),.26);
 assert.equal(pricing.estimateCostUsd("gpt-5.4",300000,10000),1.725);
 assert(Math.abs(pricing.estimateCostUsd("gemini-3.6-flash",100000,10000)-.225)<1e-12);
});

test("New Mantle vendors survive picker filtering",()=>{
 const ids=["minimax.minimax-m2.5","mistral.devstral-2-123b","qwen.qwen3-coder-next","nvidia.nemotron-super-3-120b","mistral.mistral-large-3-675b-instruct","moonshotai.kimi-k2.5"];
 const rows=catalog.expandBedrockProviderChoices([{id:"bedrock",name:"AWS",base_url:"https://bedrock-mantle.us-east-1.api.aws/v1",models:ids.map(id=>({id,label:id}))}],{iam:false,mantle:true,bag:false});
 const visible=catalog.modelsForKeys(rows,catalog.BEDROCK_SELECT_MANTLE).map(m=>m.id);
 assert.deepEqual(visible,ids);
 for(const id of ids){assert(!catalog.modelLooksLikeOllamaLocalId(id));assert.equal(catalog.mantleWireApiForModel(id),"chat_completions");}
 assert(!catalog.isMantleCatalogModelId("mistral.mistral-large-2407-v1:0"));
});
test("Unknown AWS Claude prices do not fall back to direct rates",()=>{
 for(const id of ["anthropic.claude-opus-5-5","anthropic.claude-sonnet-5-5","anthropic.claude-haiku-5-5","au.anthropic.claude-haiku-5-5","anthropic.claude-opus-5","anthropic.claude-sonnet-5","us.anthropic.claude-fable-5-1"]) assert.equal(pricing.estimateCostUsd(id,1000,1000),null);
});

test("Switching models maps stale effort to a supported choice",()=>{
 assert.equal(selection.compatibleEffortForModel("gemini-4-argon","max"),"high");
 assert.equal(selection.compatibleEffortForModel("gemini-3.8-flash","max"),"high");
 assert.equal(selection.compatibleEffortForModel("grok-4.6","none"),"low");
 assert.equal(selection.compatibleEffortForModel("claude-fable-5-1","minimal"),"low");
 assert.equal(selection.compatibleEffortForModel("claude-haiku-5-5","minimal"),"low");
 assert.equal(selection.compatibleEffortForModel("gpt-6-astra","max"),"max");
 assert.equal(selection.compatibleEffortForModel("gemini-3.8-flash",""),"");
});

test("Mantle Grok4.6 uses its own endpoint and regional price",()=>{
 assert(catalog.MANTLE_FALLBACK_MODELS.some(m=>m.id==="xai.grok-4.6"));
 assert.equal(catalog.mantleWireApiForModel("xai.grok-4.6"),"responses");
 assert(Math.abs(pricing.estimateCostUsd("xai.grok-4.6",100000,10000)-.286)<1e-12);
 assert.equal(pricing.estimateCostUsd("global.xai.grok-4.6",100000,10000),.26);
});
test("Models added 2026-11: Gemini 4 Carbon, GPT-6 Cyber, hosted Muse", () => {
 const models = id => catalog.FALLBACK_PROVIDERS.find(p=>p.id===id).models.map(m=>m.id);
 assert(models("gemini").includes("gemini-4-carbon"));
 assert(selection.modelSupportsEffort("gemini-4-carbon"));
 assert.deepEqual(selection.effortOptionsForModel("gemini-4-carbon").map(o=>o.value),["low","medium","high"]);
 assert.equal(selection.compatibleEffortForModel("gemini-4-carbon","max"),"high");
 assert.equal(context.contextWindowFor("gemini-4-carbon"),1048576);
 assert(Math.abs(pricing.estimateCostUsd("gemini-4-carbon",100000,10000)-.6)<1e-12);
 // Gated model: priced and sized, but not offered in the picker.
 assert(!models("openai").includes("gpt-6-cyber"));
 assert.equal(context.contextWindowFor("gpt-6-cyber"),1050000);
 assert(Math.abs(pricing.estimateCostUsd("gpt-6-cyber",100000,10000)-3)<1e-12);
 assert(Math.abs(pricing.estimateCostUsd("gpt-6-cyber",300000,10000)-(300000*40+10000*150)/1e6)<1e-9);
 for (const m of ["muse-spark-1.3","muse-spark-1.3-contributor","muse-spark-1.2","muse-spark-1.1","muse-wonder-1.0"]) assert.equal(context.contextWindowFor(m),1048576);
 assert.equal(context.contextWindowFor("muse-ember-1.0"),1000000);
 assert.equal(context.contextWindowFor("Muse-Glimmer-30B"),196608);
 assert(Math.abs(pricing.estimateCostUsd("muse-spark-1.3",100000,10000)-.1675)<1e-12);
 assert(Math.abs(pricing.estimateCostUsd("muse-spark-1.3-contributor",100000,10000)-.012)<1e-12);
 assert(Math.abs(pricing.estimateCostUsd("muse-wonder-1.0",100000,10000)-.6)<1e-12);
 assert(Math.abs(pricing.estimateCostUsd("muse-ember-1.0",100000,10000)-.015)<1e-12);
 assert(Math.abs(pricing.estimateCostUsd("muse-ember-1.0",300000,10000)-.105)<1e-12);
});
test("Models added 2026-11-15: Gemini 4 Hydrogen and Claude Fable / Mythos 5.2", () => {
 const models = id => catalog.FALLBACK_PROVIDERS.find(p=>p.id===id).models.map(m=>m.id);
 assert(models("gemini").includes("gemini-4-hydrogen"));
 assert.equal(models("gemini")[0], "gemini-3.8-flash");
 assert(selection.modelSupportsEffort("gemini-4-hydrogen"));
 assert.deepEqual(selection.effortOptionsForModel("gemini-4-hydrogen").map(o=>o.value),["low","medium","high","xhigh"]);
 assert.equal(selection.compatibleEffortForModel("gemini-4-hydrogen","max"),"xhigh");
 assert.equal(context.contextWindowFor("gemini-4-hydrogen"),1048576);
 assert(Math.abs(pricing.estimateCostUsd("gemini-4-hydrogen",100000,10000)-.225)<1e-12);
 assert(Math.abs(pricing.estimateCostUsd("gemini-4-hydrogen",100000,0,undefined,"gemini",50000)-.07875)<1e-12);

 assert(models("anthropic").includes("claude-fable-5-2"));
 assert(!models("anthropic").includes("claude-mythos-5-2"));
 for (const id of ["claude-fable-5-2","claude-mythos-5-2"]) {
  assert(selection.modelSupportsEffort(id));
  assert.deepEqual(selection.effortOptionsForModel(id).map(o=>o.value),["low","medium","high","xhigh","max"]);
  assert.equal(selection.compatibleEffortForModel(id,"minimal"),"low");
  assert.equal(context.contextWindowFor(id),1000000);
  assert(Math.abs(pricing.estimateCostUsd(id,100000,10000)-1.2)<1e-12);
  assert(Math.abs(pricing.estimateCostUsd(id,100000,10000,undefined,"anthropic",50000,10000)-.83)<1e-12);
 }
 assert(models("bedrock").includes("us.anthropic.claude-fable-5-2"));
 assert(models("bedrock").includes("global.anthropic.claude-fable-5-2"));
 assert(catalog.MANTLE_FALLBACK_MODELS.some(m=>m.id==="anthropic.claude-fable-5-2"));
 for (const id of ["us.anthropic.claude-fable-5-2","global.anthropic.claude-fable-5-2","anthropic.claude-fable-5-2"]) {
  assert.equal(context.contextWindowFor(id),1000000);
  assert.equal(pricing.estimateCostUsd(id,1000,1000),null);
 }
});

test("Current direct models use matching context, efforts and standard prices", () => {
  for (const [id, provider, cost] of [
    ["gemini-helium", "gemini", .225], ["gemini-4-neon", "gemini", .45],
    ["claude-opus-5-6", "anthropic", .6], ["claude-sonnet-5-6", "anthropic", .3],
  ]) {
    assert(catalog.FALLBACK_PROVIDERS.find(p => p.id === provider).models.some(m => m.id === id));
    assert(selection.modelSupportsEffort(id));
    assert(!selection.modelSupportsFastMode(id, provider, ""));
    assert.equal(context.contextWindowFor(id), provider === "gemini" ? 1048576 : 1000000);
    for (const suffix of ["", "_snapshot-1", "-20261221"]) {
      assert(Math.abs(pricing.estimateCostUsd(id + suffix, 100000, 10000) - cost) < 1e-12);
    }
  }
  assert.equal(selection.compatibleEffortForModel("gemini-helium", "minimal"), "minimal");
  assert.equal(selection.compatibleEffortForModel("gemini-4-neon", "minimal"), "low");
  assert.equal(selection.compatibleEffortForModel("gemini-4-neon", "max"), "xhigh");
  assert.equal(pricing.estimateCostUsd("constructor", 1, 1), null);
});
