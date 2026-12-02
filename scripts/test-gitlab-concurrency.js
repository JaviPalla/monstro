"use strict";
/**
 * Guarda del tope de peticiones simultáneas a GitLab (glFetch en src/gitlab/core.js): con 20 llamadas a
 * la vez nunca hay más de 6 en vuelo, todas terminan, el hueco no se suelta hasta leer el cuerpo y un
 * fallo (red o cuerpo ilegible) también lo suelta. `node scripts/test-gitlab-concurrency.js`
 */
const assert = require("assert");
const Module = require("module");

// core.js arrastra config.js → electron, que no está en el CI (test:nodeps corre sin `npm ci`).
const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "electron") return { app: { getPath: () => require("os").tmpdir() } };
  return realLoad.call(this, request, parent, isMain);
};
const { glFetch } = require("../src/gitlab/core");
Module._load = realLoad;

let open = 0;
let peak = 0;
// fetch falso: la "conexión" sigue abierta hasta que se lee el cuerpo, como en la realidad.
global.fetch = async (url) => {
  open++;
  peak = Math.max(peak, open);
  await new Promise((resolve) => setTimeout(resolve, 5));
  if (url === "fail") {
    open--;
    throw new Error("red caída");
  }
  return {
    ok: true,
    text: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      open--;
      if (url === "bad-body") throw new Error("cuerpo ilegible");
      return url;
    },
  };
};

(async () => {
  const urls = Array.from({ length: 20 }, (_, i) => (i === 3 ? "fail" : i === 7 ? "bad-body" : `u${i}`));
  const results = await Promise.allSettled(urls.map((u) => glFetch(u, {}, (r) => r.text())));
  assert.ok(peak <= 6, `como mucho 6 en vuelo, hubo ${peak}`);
  assert.strictEqual(peak, 6, "con 20 en cola se usan los 6 huecos");
  assert.strictEqual(results.filter((r) => r.status === "rejected").length, 2, "los dos fallos se propagan");
  assert.deepStrictEqual(results.filter((r) => r.status === "fulfilled").map((r) => r.value.body), urls.filter((u) => u.startsWith("u")));
  // Si los fallos no soltasen su hueco, esta tanda se quedaría esperando para siempre.
  peak = 0;
  const again = await Promise.all(Array.from({ length: 8 }, (_, i) => glFetch(`v${i}`, {}, (r) => r.text())));
  assert.strictEqual(again.length, 8);
  assert.ok(peak <= 6);
  console.log("✓ glFetch: tope de 6 en vuelo, huecos liberados también en fallos");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
