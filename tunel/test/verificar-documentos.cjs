// Carga nucleo.js + documentos.js en un DOM mínimo y verifica que las
// funciones de control/vigilia que usa la pantalla existan. No ejecuta el
// arranque real: deja readyState en "loading".
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const falso = () => ({
  addEventListener() {},
  classList: { toggle() {}, add() {}, remove() {} },
  style: {},
  textContent: "",
  hidden: true,
  setAttribute() {},
  removeAttribute() {},
  appendChild() {},
});

const contexto = {
  document: {
    readyState: "loading",
    addEventListener() {},
    createElement: falso,
    getElementById: falso,
    head: { appendChild() {} },
    body: { appendChild() {} },
  },
  location: { hostname: "localhost", origin: "http://localhost:8080", pathname: "/tunel/", search: "?m=documentos" },
  URLSearchParams, URL, Blob, atob, btoa, console,
  Date, Math, Number, String, Object, JSON,
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
  navigator: {},
  WebSocket: class { static OPEN = 1; },
};

vm.createContext(contexto);
for (const nombre of ["nucleo.js", "documentos.js"]) {
  const fuente = fs.readFileSync(path.join(__dirname, "..", nombre), "utf8");
  vm.runInContext(fuente, contexto);
}

for (const fn of ["mandarSenal", "mantenerDespierta", "soltarVigilia", "mandarItem"]) {
  assert.equal(typeof contexto[fn], "function", `falta ${fn}`);
}

console.log(JSON.stringify({ ok: true, funciones: ["mandarSenal", "mantenerDespierta", "soltarVigilia", "mandarItem"] }));
