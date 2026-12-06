/* =====================================================================
   Túnel — el motor compartido.
   Lo que necesitan las dos pantallas: la sesión, el código, el QR, los
   nombres de archivo y la descarga. Nada de acá sabe si lo que se manda
   es una foto o un archivo.
   ===================================================================== */

const ES_LOCAL = location.hostname === "localhost" || location.hostname === "127.0.0.1";

// Orígenes que pueden usarse como API. El `?api=` es solo para la aceptación
// en el subdominio temporal; no se acepta cualquier URL.
var API_PERMITIDAS = [
    "https://tunel.choquevolqueta.com",
    "https://tunel-prueba.choquevolqueta.com",
    "http://127.0.0.1:8788",
    "http://localhost:8788",
];

function apiPermitida(valor) {
    try {
        return API_PERMITIDAS.includes(new URL(valor).origin);
    } catch {
        return false;
    }
}

function apiDePagina() {
    try {
        const pedido = new URLSearchParams(location.search).get("api");
        return pedido && apiPermitida(pedido) ? new URL(pedido).origin : null;
    } catch {
        return null;
    }
}

// Todo lo de abajo es `var` a propósito: queda a la vista desde la consola,
// que es como se prueba el módulo a mano.
var API_BASE = apiDePagina() ?? (ES_LOCAL ? "http://127.0.0.1:8788" : "https://tunel.choquevolqueta.com");
var PAGINA = location.origin + location.pathname;

function urlEmisor(codigo, modo) {
    const url = new URL(PAGINA);
    url.searchParams.set("s", codigo);
    if (modo === "documentos") url.searchParams.set("m", "documentos");
    const api = apiDePagina();
    if (api) url.searchParams.set("api", api);
    return url.toString();
}

// El modo lo decide la URL: `?m=documentos` es la pantalla de documentos; sin
// nada, la de fotos (que es la que ya funcionaba).
var MODO = new URLSearchParams(location.search).get("m") === "documentos" ? "documentos" : "fotos";

const el = (id) => document.getElementById(id);

/* ---------------------------------------------------------------- QR */

function dibujarQr(texto) {
    const qr = qrcode(0, "M");
    qr.addData(texto);
    qr.make();

    const n = qr.getModuleCount();
    const margen = 4; // el margen que pide el estándar
    const lona = el("qr");
    const dpr = Math.min(window.devicePixelRatio || 1, 3);

    // Se redondea para arriba: mejor un canvas un poco más grande que uno
    // estirado y borroso. El tamaño visible lo pone el CSS.
    const escala = Math.max(2, Math.ceil((320 * dpr) / (n + margen * 2)));
    const lado = (n + margen * 2) * escala;

    lona.width = lado;
    lona.height = lado;

    const ctx = lona.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, lado, lado);
    ctx.fillStyle = "#000000";
    for (let fila = 0; fila < n; fila++) {
        for (let col = 0; col < n; col++) {
            if (qr.isDark(fila, col)) {
                ctx.fillRect((col + margen) * escala, (fila + margen) * escala, escala, escala);
            }
        }
    }
}

/* ------------------------------------------------------------ sesión */

// El modo es opcional. Sin él el pedido sale sin cuerpo y sin cabecera, igual
// que siempre: el servidor asume fotos, y el camino que ya funciona no cambia
// ni el pedido que manda.
async function crearSesion(modo) {
    const pedido = { method: "POST" };
    if (modo) {
        pedido.headers = { "Content-Type": "application/json" };
        pedido.body = JSON.stringify({ modo });
    }

    const respuesta = await fetch(API_BASE + "/session", pedido);
    if (!respuesta.ok) {
        // El código viaja con el error para que el que atiende sepa si es falta
        // de cupo (429), un servidor caído (5xx) o la red. El motivo es el
        // `error` del JSON propio; cuando corta Cloudflare el cuerpo es HTML.
        const error = new Error("sin-sesion");
        error.estado = respuesta.status;
        error.motivo = null;
        try {
            const datos = JSON.parse(await respuesta.text());
            if (datos && datos.error) error.motivo = datos.error;
        } catch {}
        throw error;
    }
    return (await respuesta.json()).codigo;
}

/* -------------------------------------------------- sesión recordada */

// La sesión vive 30 minutos en el servidor (TTL deslizante). Un F5 no tiene
// por qué pedir un código nuevo: se guarda el código por pestaña y se reusa
// mientras siga fresco; el guardado envejece con cada mensaje, igual que el
// servidor.
var CLAVE_SESION_GUARDADA = "tunel.sesion";
var VIDA_SESION_MS = 30 * 60 * 1000;

// sessionStorage puede no existir o tirar (modo privado, file://). Si falla, el
// túnel sigue funcionando: solo pierde el reuso.
function almacenDeSesion() {
    try {
        return sessionStorage;
    } catch {
        return null;
    }
}

function leerSesionGuardada(almacen, ahora, ttlMs, modo) {
    if (!almacen) return null;
    try {
        const crudo = almacen.getItem(CLAVE_SESION_GUARDADA);
        if (!crudo) return null;
        const dato = JSON.parse(crudo);
        if (!dato || typeof dato.codigo !== "string" || !dato.codigo) return null;
        if (dato.modo !== modo) return null;
        if (typeof dato.ts !== "number" || !Number.isFinite(dato.ts)) return null;
        if (ahora - dato.ts >= ttlMs) return null;
        return dato.codigo;
    } catch {
        return null;
    }
}

function guardarSesion(almacen, codigo, ahora, modo) {
    if (!almacen) return;
    try {
        almacen.setItem(CLAVE_SESION_GUARDADA, JSON.stringify({ codigo, ts: ahora, modo }));
    } catch {}
}

function tocarSesionGuardada(almacen, ahora) {
    if (!almacen) return;
    try {
        const crudo = almacen.getItem(CLAVE_SESION_GUARDADA);
        if (!crudo) return;
        const dato = JSON.parse(crudo);
        if (!dato || typeof dato.codigo !== "string") return;
        dato.ts = ahora;
        almacen.setItem(CLAVE_SESION_GUARDADA, JSON.stringify(dato));
    } catch {}
}

function olvidarSesion(almacen) {
    if (!almacen) return;
    try {
        almacen.removeItem(CLAVE_SESION_GUARDADA);
    } catch {}
}

// Un cierre por expiración duerme ya. Cualquier otro cierre reintenta hasta
// agotar los intentos; si no hay más, también duerme.
function decidirCierre(codigo, intentos, maxIntentos) {
    if (codigo === 4002) return "dormir";
    return intentos < maxIntentos ? "reintentar" : "dormir";
}

// El cierre del emisor de fotos. Un 4002 es sesión vencida; un 4004 es que
// otra pestaña tomó el relevo; un 4001 es que hay otro celular conectado.
function decidirCierreEmisor(codigo) {
    if (codigo === 4001) return "ocupado";
    if (codigo === 4002) return "terminada";
    if (codigo === 4004) return "reemplazado";
    return "reintentar";
}

// La causa del fallo. Existe para no mezclar presupuestos: los reintentos que
// gastó una caída de red no pueden dejar sin intentos a la cuota, ni al revés.
function causaDeSinSesion(error) {
    if (error && error.estado === 429) return "pausa";
    if (error && error.estado >= 500) return "servidor";
    return "red";
}

// Qué hacer cuando el servidor no quiere dar una sesión. Puro: recibe el error
// y cuántos intentos van, y el que llama espera y pinta.
//
// El reintento por falta de cupo es lento a propósito. Insistir cada dos
// segundos no consigue una sesión, y en la pantalla se lee como si el local se
// hubiera quedado sin internet justo cuando más se está usando el túnel.
function decidirSinSesion(error, intentos) {
    const causa = causaDeSinSesion(error);
    if (causa === "pausa") {
        // Cuatro vueltas de espera y después se queda quieto hasta que alguien
        // toque "Reintentar": no tiene sentido insistirle a una cuota agotada.
        if (intentos >= 4) return { accion: "dormir", esperaMs: 0, texto: "Túnel en pausa" };
        return {
            accion: "pausa",
            esperaMs: Math.min(30000 * Math.pow(2, intentos), 120000),
            texto: "Túnel en pausa",
        };
    }
    if (causa === "servidor") {
        return { accion: "reintentar", esperaMs: 5000, texto: "Servidor ocupado, reintentando" };
    }
    return { accion: "reintentar", esperaMs: 2000, texto: "Sin conexión, reintentando" };
}

// Un poco de azar para que las PCs que caen juntas no reintenten al mismo
// segundo: ±20% alcanza para desfasarlas sin cambiar el orden de magnitud.
function conJitter(esperaMs, aleatorio = Math.random) {
    return Math.round(esperaMs * (0.8 + aleatorio() * 0.4));
}

var dormida = false;
// Lo que dice el chip con la pantalla en modo aviso. Cambia según el motivo: no
// es lo mismo una sesión que venció que un relay que se quedó sin cupo.
var textoDormida = "Sesión terminada";
// El aviso por falta de sesión: cuántas veces se intentó y el reintento en cola.
var intentosSinSesion = 0;
var causaSinSesion = null;
var temporizadorSinSesion = null;
var NOTA_PAUSA = "El servicio alcanzó su límite de uso por hoy. Avisá al encargado; el botón vuelve a intentar.";

function mostrarDormida() {
    dormida = true;
    const qrVivo = el("qr-vivo");
    const bloque = el("bloque-dormida");
    if (qrVivo) qrVivo.hidden = true;
    if (bloque) bloque.hidden = false;
    el("estado").classList.remove("esta-conectado");
    el("estado-texto").textContent = textoDormida;
}

// El mismo bloque sirve para la sesión vencida y para el relay sin cupo: lo
// único que cambia es el texto y el botón.
function mostrarAviso(titulo, nota, boton) {
    textoDormida = titulo;
    const elTitulo = el("dormida-titulo");
    const elNota = el("dormida-nota");
    const elBoton = el("btn-reactivar");
    if (elTitulo) elTitulo.textContent = titulo;
    if (elNota) elNota.textContent = nota;
    if (elBoton) elBoton.textContent = boton;
    mostrarDormida();
}

function cancelarReintento() {
    if (temporizadorSinSesion === null) return;
    clearTimeout(temporizadorSinSesion);
    temporizadorSinSesion = null;
}

// Un solo lugar para las dos pantallas. `alReintentar` vuelve a arrancar y
// `pintarTexto` escribe el aviso corto del chip, que cada pantalla pinta a su
// manera. Si el reintento no va a ocurrir, queda el botón como única salida.
function atenderSinSesion(error, alReintentar, pintarTexto) {
    const causa = causaDeSinSesion(error);
    if (causa !== causaSinSesion) {
        // Cambió el motivo: el presupuesto de intentos arranca de cero otra vez.
        causaSinSesion = causa;
        intentosSinSesion = 0;
    }

    const decision = decidirSinSesion(error, intentosSinSesion);
    intentosSinSesion += 1;

    if (decision.accion === "reintentar") {
        pintarTexto(decision.texto);
    } else {
        mostrarAviso(decision.texto, NOTA_PAUSA, "Reintentar");
    }

    if (decision.accion !== "dormir") {
        cancelarReintento();
        temporizadorSinSesion = setTimeout(alReintentar, conJitter(decision.esperaMs));
    }
}

function mostrarQrVivo() {
    dormida = false;
    textoDormida = "Sesión terminada";
    cancelarReintento();
    const qrVivo = el("qr-vivo");
    const bloque = el("bloque-dormida");
    if (qrVivo) qrVivo.hidden = false;
    if (bloque) bloque.hidden = true;
}

// El mismo WebSocket para las dos pantallas: quien lo pide decide qué hacer con
// cada mensaje que llega.
function abrirSocket(codigo, rol, alMensaje, alBinario) {
    const ws = new WebSocket(urlControl(codigo, rol, cidDeSesion()));
    // El control es JSON; el binario queda por compatibilidad con el cliente
    // viejo, pero la VPS-only no lo usa para archivos.
    ws.binaryType = "arraybuffer";
    ws.onmessage = (evento) => {
        if (typeof evento.data !== "string") {
            alBinario?.(evento.data);
            return;
        }
        let mensaje;
        try {
            mensaje = JSON.parse(evento.data);
        } catch {
            return;
        }
        if (mensaje.type === "ping") {
            ws.send(JSON.stringify({ type: "pong" }));
            return;
        }
        alMensaje(mensaje);
    };
    return ws;
}

/* -------------------------------------------------- control y datos */

var CLAVE_CID = "tunel.cid";

// Un identificador estable por pestaña. Es lo que permite reconectar y
// reemplazar el socket viejo sin que un segundo celular pise al primero.
function cidDeSesion() {
    try {
        const guardado = sessionStorage.getItem(CLAVE_CID);
        if (guardado) return guardado;
        const nuevo = crypto.randomUUID
            ? crypto.randomUUID()
            : String(Date.now()) + Math.random().toString(16).slice(2);
        sessionStorage.setItem(CLAVE_CID, nuevo);
        return nuevo;
    } catch {
        return "cid-" + Math.random().toString(16).slice(2);
    }
}

function urlControl(codigo, rol, cid) {
    return API_BASE.replace(/^http/, "ws") + "/ws/" + codigo + "?rol=" + rol + "&cid=" + encodeURIComponent(cid);
}

function conIntervaloDeLatido(cb, ms = 60000) {
    if (typeof setInterval !== "function") return () => {};
    const reloj = setInterval(cb, ms);
    return () => clearInterval(reloj);
}

// Sube un Blob por HTTP. `desde` permite reanudar; el servidor exige que
// coincida con los bytes que ya tiene. Devuelve un error corto para la UI.
function subirArchivo({ codigo, token, id, nombre, tipo, bytes, desde = 0, archivo, onProgreso }) {
    return new Promise((resolver) => {
        const xhr = new XMLHttpRequest();
        let terminado = false;
        let ultimoProgreso = Date.now();
        const vigilante = setInterval(() => {
            if (Date.now() - ultimoProgreso > 25000) {
                try {
                    xhr.abort();
                } catch {}
            }
        }, 5000);
        const terminar = (resultado) => {
            if (terminado) return;
            terminado = true;
            clearInterval(vigilante);
            resolver(resultado);
        };

        xhr.open("POST", API_BASE + "/subir/" + codigo);
        xhr.setRequestHeader("X-Token", token);
        xhr.setRequestHeader("X-Id", id);
        xhr.setRequestHeader("X-Nombre", encodeURIComponent(nombre));
        xhr.setRequestHeader("X-Tipo", tipo);
        xhr.setRequestHeader("X-Bytes", String(bytes));
        xhr.setRequestHeader("X-Desde", String(desde));

        if (xhr.upload && onProgreso) {
            xhr.upload.onprogress = (evento) => {
                ultimoProgreso = Date.now();
                if (evento.lengthComputable) onProgreso(desde + evento.loaded, bytes);
            };
        } else if (xhr.upload) {
            xhr.upload.onprogress = () => {
                ultimoProgreso = Date.now();
            };
        }

        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                terminar({ ok: true, status: xhr.status });
                return;
            }
            let desde = null;
            try {
                const datos = JSON.parse(xhr.responseText);
                if (Number.isFinite(datos.desde)) desde = datos.desde;
            } catch {}
            const error =
                xhr.status === 409 ? "sin-pc" :
                xhr.status === 413 ? "grande" :
                xhr.status === 415 ? "tipo" :
                xhr.status === 416 ? "rango" :
                xhr.status === 429 ? "limite" :
                xhr.status === 404 ? "sin-sesion" : "otro";
            terminar({ ok: false, status: xhr.status, error, desde });
        };
        xhr.onerror = () => terminar({ ok: false, error: "red" });
        xhr.onabort = () => terminar({ ok: false, error: "red" });
        xhr.ontimeout = () => terminar({ ok: false, error: "red" });

        xhr.send(archivo.slice(desde));
    });
}

// Baja un archivo por HTTP y lo arma como Blob. Para 50 MiB entra en memoria;
// si algún día se necesita guardar directo a disco, se evalúa aparte.
async function bajarArchivo({ codigo, id, token, desde = 0, onProgreso }) {
    const respuesta = await fetch(
        API_BASE + "/bajar/" + codigo + "/" + encodeURIComponent(id),
        { headers: { "X-Token": token, "X-Desde": String(desde) } },
    );

    if (!respuesta.ok) {
        let datos = {};
        try {
            datos = await respuesta.json();
        } catch {}
        const error =
            respuesta.status === 409 ? "sin-pc" :
            respuesta.status === 404 ? "sin-anuncio" :
            respuesta.status === 416 ? "rango" :
            respuesta.status === 429 ? "capacidad" : "otro";
        return {
            ok: false,
            status: respuesta.status,
            error,
            recibidos: Number.isFinite(datos.recibidos) ? datos.recibidos : null,
        };
    }

    const total = Number(respuesta.headers.get("content-length")) || 0;
    const tipo = respuesta.headers.get("content-type") || "application/octet-stream";
    const lector = respuesta.body?.getReader();
    const trozos = [];
    let recibidos = 0;

    if (lector) {
        while (true) {
            const { done, value } = await lector.read();
            if (done) break;
            trozos.push(value);
            recibidos += value.length;
            onProgreso?.(recibidos, total);
        }
    } else {
        const buffer = new Uint8Array(await respuesta.arrayBuffer());
        trozos.push(buffer);
        recibidos = buffer.length;
    }

    return { ok: true, blob: new Blob(trozos, { type: tipo }), bytes: recibidos };
}

/* -------------------------------------------- nombres y descargas */

function fechaDe(valor) {
    if (typeof valor !== "string" || valor === "") return null;
    const fecha = new Date(valor);
    return Number.isNaN(fecha.getTime()) ? null : fecha;
}

function nombreArchivo(at, ahora = new Date()) {
    const fecha = fechaDe(at) ?? ahora;
    const dos = (n) => String(n).padStart(2, "0");
    return (
        "foto-" + fecha.getFullYear() + "-" + dos(fecha.getMonth() + 1) + "-" + dos(fecha.getDate()) +
        "-" + dos(fecha.getHours()) + dos(fecha.getMinutes()) + ".jpg"
    );
}

function horaDe(at, ahora = new Date()) {
    const fecha = fechaDe(at) ?? ahora;
    const dos = (n) => String(n).padStart(2, "0");
    return dos(fecha.getHours()) + ":" + dos(fecha.getMinutes());
}

// El tamaño, como se lee en pantalla.
function formatearBytes(n) {
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return Math.round(n / 1024) + " KB";
    return (n / (1024 * 1024)).toFixed(1).replace(".", ",") + " MB";
}

// Cuántos pedazos y de qué tamaño: lo usa el envío por el canal de datos.
function trocear(total, tamano) {
    const cantidad = Math.max(1, Math.ceil(total / tamano));
    return { cantidad, ultimo: total - tamano * (cantidad - 1) };
}

/* ------------------------------------------------------ piezas del archivo */

// 64 KB por pieza: el canal de datos rechaza un frame de 1 MiB ("larger than
// max-message-size"), y 64 KB es lo que aguantan todos los navegadores. Con la
// ventana de 4 hay 256 KB en vuelo, más que suficiente para saturar la subida de
// un celular.
var PIEZA_BYTES = 65536;

// Cuántas piezas puede haber sin confirmar. Cuatro saturan el enlace sin que la
// memoria del otro lado crezca.
var VENTANA_PIEZAS = 4;

function piezasDe(total, tamano = PIEZA_BYTES) {
    if (!total || total <= 0) return { cantidad: 0 };
    return { cantidad: Math.ceil(total / tamano) };
}

// El tramo de bytes que ocupa una pieza; `hasta` no se incluye.
function tramoDe(indice, tamano, total) {
    const desde = indice * tamano;
    return { desde, hasta: Math.min(desde + tamano, total) };
}

// La primera pieza que falta: es el punto donde se reanuda.
function primeraFaltante(recibidas, cantidad) {
    for (let i = 0; i < cantidad; i++) {
        if (!recibidas.has(i)) return i;
    }
    return cantidad;
}

function estanTodas(recibidas, cantidad) {
    return primeraFaltante(recibidas, cantidad) === cantidad;
}

/* ------------------------------------------------------ la lista elegida */

// Dos archivos son el mismo si coinciden nombre, tamaño y fecha: es lo que los
// distingue sin tener que leerlos enteros.
function claveDeElegido(item) {
    return item.nombre + "\u0000" + item.bytes + "\u0000" + (item.ultimo || 0);
}

// Suma lo que se acaba de elegir a lo que ya estaba elegido. En el celular se
// elige de a tandas —una foto desde la cámara, un PDF desde descargas—, así que
// la segunda vuelta tiene que conservar la primera. El mismo archivo elegido dos
// veces no se duplica, y lo que no entra por el tope se informa en vez de
// desaparecer en silencio.
function sumarElegidos(previos, nuevos, tope) {
    const lista = [...previos];
    const vistos = new Set(lista.map(claveDeElegido));
    let agregados = 0;
    let repetidos = 0;
    let sobrantes = 0;

    for (const item of nuevos) {
        const clave = claveDeElegido(item);
        if (vistos.has(clave)) {
            repetidos++;
            continue;
        }
        if (lista.length >= tope) {
            sobrantes++;
            continue;
        }
        lista.push(item);
        vistos.add(clave);
        agregados++;
    }

    return { lista, agregados, repetidos, sobrantes };
}

// El trozo del canal de datos es del cliente: el Worker no lo usa (no ve los
// bytes cuando el envío va directo).
var TAMANO_TROZO = 16384;

// La descarga, en un solo lugar: la usan la foto y los archivos.
// El `revoke` va con retraso: si se suelta la URL en el acto, algunos
// navegadores cortan la descarga que acaba de empezar.
function guardarBlob(blob, nombre) {
    const url = URL.createObjectURL(blob);
    const enlace = document.createElement("a");
    enlace.href = url;
    enlace.download = nombre;
    document.body.appendChild(enlace);
    enlace.click();
    enlace.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// La pantalla de documentos se baja solo cuando hace falta: en modo fotos no se
// paga su peso ni su riesgo.
if (MODO === "documentos") {
    const script = document.createElement("script");
    script.src = "documentos.js?v=20261206";
    document.head.appendChild(script);
}

/* ------------------------------------------------------- el interruptor */

// Cambiar de modo es empezar de nuevo: sesión nueva y QR nuevo. Se avisa, porque
// el código que está en pantalla deja de servir.
function pedirCambioDeModo(modo) {
    if (modo === MODO) return;
    const aviso = "Se crea una sesión nueva y el código que está en pantalla deja de servir. ¿Seguimos?";
    if (!confirm(aviso)) return;

    const url = new URL(location.href);
    if (modo === "documentos") url.searchParams.set("m", "documentos");
    else url.searchParams.delete("m");
    url.searchParams.delete("s");
    location.href = url.toString();
}

document.addEventListener("DOMContentLoaded", () => {
    const btnReactivar = el("btn-reactivar");
    if (btnReactivar) {
        btnReactivar.addEventListener("click", () => {
            olvidarSesion(almacenDeSesion());
            if (MODO === "documentos") arrancarMostrador();
            else arrancarComoPc();
        });
    }

    const aFotos = el("btn-modo-fotos");
    const aDocs = el("btn-modo-documentos");
    if (!aFotos || !aDocs) return;

    aFotos.classList.toggle("tunel-modo-activo", MODO === "fotos");
    aDocs.classList.toggle("tunel-modo-activo", MODO === "documentos");
    aFotos.addEventListener("click", () => pedirCambioDeModo("fotos"));
    aDocs.addEventListener("click", () => pedirCambioDeModo("documentos"));
});
