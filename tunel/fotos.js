/* =====================================================================
   Túnel de fotos — la pantalla.
   Una sola página con dos roles, decididos por la URL y no por el
   user-agent: sin `?s=` es la PC que escucha, con `?s=` es el celular
   que saca la foto y la manda.
   El motor (sesión, QR, nombres, descarga) vive en `nucleo.js`.
   ===================================================================== */

// Se puede bajar desde la consola para no esperar 10 minutos en una prueba.
var borradoMs = 10 * 60 * 1000;

// El mismo tope que aplica el Worker. Está repetido a propósito: son dos
// despliegues distintos y no hay build que comparta el número.
var MAX_JPEG_BYTES = 5 * 1024 * 1024;

var codigoActual = null;
var socketPc = null;
var intentosReconexion = 0;
var urlFoto = null;
var blobFoto = null;
var atFoto = null;
var temporizadorBorrado = null;
var emisorConectado = false;
var textoDeEstado = null;
var tokenPc = null;
var pararLatido = null;
var esperandoListo = null;
var reintentosEmisor = 0;

/* ---------------------------------------------------- la pantalla de la PC */

// La PC muestra una sola cosa por vez, siempre al lado del QR: así el
// procedimiento entero entra en la pantalla y nadie tiene que scrollear.
// El chip de arriba dice el estado real, no el que estaba antes.
function pintarEscenario() {
    const hayFoto = urlFoto !== null;
    el("bloque-foto").hidden = !hayFoto;
    el("bloque-espera").hidden = dormida || hayFoto || !emisorConectado;
    el("bloque-libre").hidden = dormida || hayFoto || emisorConectado;

    el("estado-texto").textContent = dormida ? textoDormida : (
        textoDeEstado ?? (
            hayFoto ? "Foto recibida" : emisorConectado ? "Celular conectado" : "Esperando conexión"
        )
    );
    el("estado").classList.toggle("esta-conectado", !dormida && (emisorConectado || hayFoto));
}

// El texto excepcional ("sin conexión, reintentando") dura hasta el próximo
// aviso del servidor.
function pintarEstado(conectado, texto) {
    emisorConectado = !!conectado;
    textoDeEstado = texto ?? null;
    pintarEscenario();
}

function conectarComoPc(codigo) {
    if (socketPc) {
        socketPc.onclose = null;
        socketPc.close();
    }

    const ws = new WebSocket(urlControl(codigo, "pc", cidDeSesion()));
    socketPc = ws;
    ws.onopen = () => {
        intentosReconexion = 0;
        pararLatido = conIntervaloDeLatido(() => {
            if (document.visibilityState === "visible" && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "latido" }));
            }
        });
    };

    ws.onmessage = (evento) => {
        // Cada mensaje del servidor corre el reloj de la sesión, igual que el
        // TTL deslizante del otro lado.
        tocarSesionGuardada(almacenDeSesion(), Date.now());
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
        if (mensaje.type === "bienvenida") {
            tokenPc = mensaje.token;
            return;
        }
        if (mensaje.type === "estado") {
            pintarEstado(!!mensaje.emisor);
            return;
        }
        if (mensaje.type === "item" && mensaje.tipo === "image/jpeg") {
            recibirFoto(mensaje);
        }
    };

    ws.onclose = (evento) => {
        if (pararLatido) {
            pararLatido();
            pararLatido = null;
        }
        if (socketPc === ws) reconectar(codigo, evento.code);
    };
}

function recibirFoto(mensaje) {
    if (!tokenPc) return;
    bajarArchivo({ codigo: codigoActual, id: mensaje.id, token: tokenPc })
        .then((resultado) => {
            if (!resultado.ok) {
                textoDeEstado = "No se pudo bajar la foto";
                pintarEscenario();
                return;
            }
            mostrarFoto(resultado.blob, new Date().toISOString());
        })
        .catch(() => {
            textoDeEstado = "No se pudo bajar la foto";
            pintarEscenario();
        });
}

function reconectar(codigo, codigoCierre) {
    socketPc = null;
    if (codigoCierre === 4004) {
        textoDeEstado = "Se abrió en otra pestaña";
        dormirSesion();
        return;
    }
    if (decidirCierre(codigoCierre, intentosReconexion, 3) === "dormir") {
        dormirSesion();
        return;
    }
    const espera = 1000 * Math.pow(2, intentosReconexion);
    intentosReconexion++;
    pintarEstado(false, "Sin conexión, reintentando");
    setTimeout(() => {
        if (!socketPc) conectarComoPc(codigo);
    }, espera);
}

function dormirSesion() {
    intentosReconexion = 0;
    if (pararLatido) {
        pararLatido();
        pararLatido = null;
    }
    emisorConectado = false;
    textoDeEstado = null;
    if (socketPc) {
        socketPc.onclose = null;
        socketPc.close();
        socketPc = null;
    }
    olvidarSesion(almacenDeSesion());
    mostrarDormida();
    pintarEscenario();
}

/* -------------------------------------------------- la foto recibida */

// El base64 se pasa a bytes por su cuenta: un spread de 600 KB revienta.
function base64ABytes(base64) {
    const binario = atob(base64);
    const bytes = new Uint8Array(binario.length);
    for (let i = 0; i < binario.length; i++) bytes[i] = binario.charCodeAt(i);
    return bytes;
}

function mostrarFoto(blob, at) {
    borrarFoto(); // la nueva reemplaza a la vieja

    blobFoto = blob;
    urlFoto = URL.createObjectURL(blob);
    atFoto = at ?? null;

    el("foto").src = urlFoto;
    el("foto-hora").textContent = horaDe(atFoto);
    el("foto-detalle").textContent =
        "Recibida a las " + horaDe(atFoto) + ". Se borra sola en 10 minutos si no la guardás.";
    pintarEscenario();

    clearTimeout(temporizadorBorrado);
    temporizadorBorrado = setTimeout(borrarFoto, borradoMs);
}

function guardarFoto() {
    if (!blobFoto) return;
    guardarBlob(blobFoto, nombreArchivo(atFoto));
}

function borrarFoto() {
    clearTimeout(temporizadorBorrado);
    temporizadorBorrado = null;
    if (urlFoto) {
        URL.revokeObjectURL(urlFoto);
        urlFoto = null;
    }
    atFoto = null;
    blobFoto = null;
    el("foto").removeAttribute("src");
    el("foto-detalle").textContent = "";
    pintarEscenario();
}

/* ---------------------------------------------------------- arranque */

async function arrancarComoPc() {
    intentosReconexion = 0;
    tokenPc = null;
    mostrarQrVivo();
    pintarEstado(false);

    const almacen = almacenDeSesion();
    const recordada = leerSesionGuardada(almacen, Date.now(), VIDA_SESION_MS, "fotos");

    // Recarga con la sesión todavía viva: se reusa el código. Crear otra
    // gastaría un Durable Object entero por nada.
    if (recordada) {
        codigoActual = recordada;
        mostrarCodigoPc();
        conectarComoPc(codigoActual);
        return;
    }

    try {
        codigoActual = await crearSesion();
    } catch (error) {
        atenderSinSesion(error, arrancarComoPc, (texto) => pintarEstado(false, texto));
        return;
    }

    intentosSinSesion = 0;
    causaSinSesion = null;
    guardarSesion(almacen, codigoActual, Date.now(), "fotos");
    mostrarCodigoPc();
    conectarComoPc(codigoActual);
}

function mostrarCodigoPc() {
    const urlDelEmisor = urlEmisor(codigoActual);
    el("codigo").textContent = codigoActual;
    el("qr-url").textContent = "¿No lee el código? Escribe esta dirección en el celular: " + urlDelEmisor;
    dibujarQr(urlDelEmisor);
}

/* ------------------------------------------------- el celular emisor */

var streamCamara = null;
var socketEmisor = null;
var tokenEmisor = null;

// Zoom: se usa el del dispositivo si sabe hacerlo, y si no, se recorta el
// centro del cuadro (que funciona en cualquier teléfono, perdiendo resolución).
// El control es un slider: con el rango real del teléfono, que llega a 10×, unos
// pocos pasos fijos saltan de 1× a 3× de un toque.
var ZOOM_DIGITAL_MIN = 1;
var ZOOM_DIGITAL_MAX = 3;
var pistaCamara = null;
var zoomInfo = { min: 1, max: 3, paso: 0.1 };
var zoomActual = 1;
var modoZoom = "digital";
var zoomDigital = 1;
var linternaPrendida = false;
var relojZoom = null;

function avisoCelular(texto) {
    el("aviso-celular").textContent = texto ?? "";
}

function conectarComoEmisor(codigo) {
    if (socketEmisor) {
        socketEmisor.onclose = null;
        socketEmisor.close();
    }

    const ws = new WebSocket(urlControl(codigo, "emisor", cidDeSesion()));
    socketEmisor = ws;

    ws.onopen = () => {
        reintentosEmisor = 0;
    };

    // El token que la PC espera con cada foto: sin él, cualquiera con el código
    // podría meterle una imagen, y un celular rechazado también.
    ws.onmessage = (evento) => {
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
        if (mensaje.type === "bienvenida") {
            tokenEmisor = mensaje.token;
            reintentosEmisor = 0;
            el("btn-disparar").disabled = false;
            return;
        }
        if (mensaje.type === "listo" && esperandoListo && mensaje.id === esperandoListo.id) {
            esperandoListo.resolver();
            esperandoListo = null;
            return;
        }
        if (mensaje.type === "item-error" && esperandoListo && mensaje.id === esperandoListo.id) {
            const fallo = new Error("item-error");
            fallo.motivo = mensaje.motivo;
            esperandoListo.rechazar(fallo);
            esperandoListo = null;
        }
    };

    ws.onclose = (evento) => {
        if (socketEmisor !== ws) return;
        socketEmisor = null;
        el("btn-disparar").disabled = true;

        if (esperandoListo) {
            clearTimeout(esperandoListo.reloj);
            esperandoListo.rechazar(new Error("sin-pc"));
            esperandoListo = null;
        }

        const decision = decidirCierreEmisor(evento.code);
        if (decision === "ocupado") {
            avisoCelular("Esta sesión ya tiene un celular conectado. Pedile a la PC un código nuevo.");
            return;
        }
        if (decision === "terminada") {
            avisoCelular("La sesión terminó. Pedile a la PC un código nuevo.");
            return;
        }
        if (decision === "reemplazado") {
            avisoCelular("Se abrió en otra pestaña.");
            return;
        }
        if (reintentosEmisor >= 5) {
            avisoCelular("La PC se desconectó. Volvé a escanear el código.");
            return;
        }

        reintentosEmisor++;
        avisoCelular("Se cortó la conexión. Reintentando…");
        setTimeout(() => {
            if (!socketEmisor) conectarComoEmisor(codigo);
        }, 1000 * Math.pow(2, reintentosEmisor - 1));
    };
}

function nuevoId() {
    return (crypto.randomUUID
        ? crypto.randomUUID()
        : String(Date.now()) + Math.random().toString(16).slice(2)
    ).slice(0, 16);
}

// La PC abre la bajada y el servidor manda "listo". Si no llega, no se sube
// nada: evita el 409 de "sin-pc" y deja el error en la pantalla.
function esperarListo(id) {
    return new Promise((resolver, rechazar) => {
        if (esperandoListo) {
            clearTimeout(esperandoListo.reloj);
            esperandoListo.rechazar(new Error("sin-pc"));
        }
        const reloj = setTimeout(() => {
            if (esperandoListo && esperandoListo.id === id) esperandoListo = null;
            rechazar(new Error("sin-pc"));
        }, 10000);
        esperandoListo = {
            id,
            reloj,
            resolver: () => {
                clearTimeout(reloj);
                resolver();
            },
            rechazar: (error) => {
                clearTimeout(reloj);
                rechazar(error);
            },
        };
    });
}

function mensajeDeCamara(error) {
    if (error && (error.name === "NotAllowedError" || error.name === "SecurityError")) {
        return "El navegador no tiene permiso para la cámara. En Chrome: tocá el candado de la barra de direcciones → Permisos → Cámara → Permitir, y recargá.";
    }
    if (error && error.name === "NotFoundError") {
        return "Este dispositivo no tiene ninguna cámara disponible.";
    }
    return "No se pudo abrir la cámara. Cerrá otras apps que la estén usando e intentá otra vez.";
}

async function activarCamara() {
    el("btn-activar-camara").disabled = true;
    try {
        streamCamara = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    } catch (error) {
        el("btn-activar-camara").disabled = false;
        avisoCelular(mensajeDeCamara(error));
        return;
    }
    el("video").srcObject = streamCamara;
    el("video").addEventListener("loadedmetadata", () => {
        const video = el("video");
        // El recuadro toma la forma real de la cámara: así lo que ves es lo que
        // sale, sin recortes escondidos.
        if (video.videoWidth && video.videoHeight) {
            el("preview").style.aspectRatio = video.videoWidth + " / " + video.videoHeight;
        }
    }, { once: true });

    el("btn-activar-camara").hidden = true;
    el("btn-disparar").hidden = false;
    prepararControles();
    pintarLinterna();
    avisoCelular("Tocá el botón rojo para tomar la foto.");
}

// Zoom por recorte: el centro del cuadro, dividido por el factor. Es lo que
// hace que el zoom funcione en cualquier teléfono, aunque el dispositivo no
// sepa hacer zoom por su cuenta.
function recorteCentrado(anchoVideo, altoVideo, factor) {
    const ancho = anchoVideo / factor;
    const alto = altoVideo / factor;
    return { x: (anchoVideo - ancho) / 2, y: (altoVideo - alto) / 2, ancho, alto };
}

function formatearZoom(valor) {
    return (Number.isInteger(valor) ? valor : valor.toFixed(1)) + "×";
}

function prepararControles() {
    const pista = streamCamara ? streamCamara.getVideoTracks()[0] : null;
    const capacidades = (pista && pista.getCapabilities && pista.getCapabilities()) || {};
    const zoom = capacidades.zoom;
    pistaCamara = pista;

    if (zoom && zoom.max > zoom.min) {
        // El teléfono sabe hacer zoom: mejor, porque no se pierde nada.
        modoZoom = "nativo";
        zoomInfo = { min: zoom.min, max: zoom.max, paso: zoom.step || 0.1 };
    } else {
        modoZoom = "digital";
        zoomInfo = { min: ZOOM_DIGITAL_MIN, max: ZOOM_DIGITAL_MAX, paso: 0.1 };
    }

    const barra = el("zoom-barra");
    barra.min = zoomInfo.min;
    barra.max = zoomInfo.max;
    barra.step = zoomInfo.paso;
    barra.value = zoomInfo.min;

    zoomActual = zoomInfo.min;
    zoomDigital = 1;

    el("zoom-controles").hidden = false;
    // La linterna es otra capacidad del mismo track: si el teléfono no la
    // expone, el botón no existe (en iPhone, por ejemplo, no existe).
    el("btn-linterna").hidden = !(pista && capacidades.torch);
    aplicarZoom(true);
}

function setZoom(valor) {
    const acotado = Math.min(zoomInfo.max, Math.max(zoomInfo.min, valor));
    zoomActual = acotado;
    el("zoom-barra").value = acotado;
    aplicarZoom();
}

function moverZoom(paso) {
    const salto = Math.max(zoomInfo.paso, (zoomInfo.max - zoomInfo.min) / 20);
    setZoom(zoomActual + paso * salto);
}

function aplicarZoom(primeraVez) {
    if (modoZoom === "nativo") {
        // El slider dispara decenas de cambios por segundo: se manda el último.
        clearTimeout(relojZoom);
        relojZoom = setTimeout(() => {
            pistaCamara.applyConstraints({ advanced: [{ zoom: zoomActual }] }).catch(() => {
                // Dijo que sabía y no aceptó: se cae al recorte, que siempre anda.
                modoZoom = "digital";
                zoomInfo = { min: ZOOM_DIGITAL_MIN, max: ZOOM_DIGITAL_MAX, paso: 0.1 };
                zoomActual = ZOOM_DIGITAL_MIN;
                const barra = el("zoom-barra");
                barra.min = zoomInfo.min;
                barra.max = zoomInfo.max;
                barra.step = zoomInfo.paso;
                barra.value = zoomActual;
                aplicarZoom(true);
            });
        }, primeraVez ? 0 : 60);
    } else {
        zoomDigital = zoomActual;
        // La previa se agranda igual que el recorte: lo que ves es lo que sale.
        el("video").style.transform = zoomDigital > 1 ? "scale(" + zoomDigital + ")" : "";
    }

    el("zoom-valor").textContent = formatearZoom(zoomActual);
    el("btn-zoom-menos").disabled = zoomActual <= zoomInfo.min + zoomInfo.paso / 2;
    el("btn-zoom-mas").disabled = zoomActual >= zoomInfo.max - zoomInfo.paso / 2;
}

async function alternarLinterna() {
    if (!pistaCamara) return;
    linternaPrendida = !linternaPrendida;
    try {
        await pistaCamara.applyConstraints({ advanced: [{ torch: linternaPrendida }] });
    } catch {
        linternaPrendida = false;
        avisoCelular("Este teléfono no deja encender la linterna desde la página.");
    }
    pintarLinterna();
}

function pintarLinterna() {
    el("btn-linterna").textContent = linternaPrendida ? "Linterna encendida" : "Linterna";
    el("btn-linterna").classList.toggle("tunel-linterna-prendida", linternaPrendida);
}

// El cuadro se copia con el lado mayor en 1600 px, que para una foto de trabajo
// sobra, y se exporta en JPEG bajando la calidad solo si hace falta.
async function comprimir(calidad) {
    const video = el("video");
    if (!video.videoWidth || !video.videoHeight) return null;

    const factor = modoZoom === "digital" ? zoomDigital : 1;
    const corte = recorteCentrado(video.videoWidth, video.videoHeight, factor);
    const escala = Math.min(1, 1600 / Math.max(corte.ancho, corte.alto));

    const lona = document.createElement("canvas");
    lona.width = Math.round(corte.ancho * escala);
    lona.height = Math.round(corte.alto * escala);
    lona.getContext("2d").drawImage(
        video,
        corte.x, corte.y, corte.ancho, corte.alto,
        0, 0, lona.width, lona.height
    );

    return await new Promise((resolver) => lona.toBlob(resolver, "image/jpeg", calidad));
}

async function disparar() {
    const boton = el("btn-disparar");
    boton.disabled = true;
    avisoCelular("Subiendo la foto…");

    try {
        if (!tokenEmisor || !socketEmisor || socketEmisor.readyState !== WebSocket.OPEN) {
            avisoCelular("Todavía se está emparejando con la PC. Esperá un segundo e intentá otra vez.");
            return;
        }

        let foto = await comprimir(0.8);
        for (const calidad of [0.6, 0.4]) {
            if (foto && foto.size <= MAX_JPEG_BYTES) break;
            foto = await comprimir(calidad);
        }

        if (!foto) {
            avisoCelular("La cámara todavía no está lista. Esperá un segundo e intentá otra vez.");
            return;
        }
        if (foto.size > MAX_JPEG_BYTES) {
            avisoCelular("La foto quedó demasiado grande para el túnel. Probá otra vez.");
            return;
        }

        const id = nuevoId();
        const nombre = nombreArchivo(new Date().toISOString());
        const listo = esperarListo(id);

        socketEmisor.send(JSON.stringify({
            type: "item",
            id,
            nombre,
            tipo: "image/jpeg",
            bytes: foto.size,
        }));

        await listo;

        const resultado = await subirArchivo({
            codigo: codigoActual,
            token: tokenEmisor,
            id,
            nombre,
            tipo: "image/jpeg",
            bytes: foto.size,
            desde: 0,
            archivo: foto,
        });

        if (resultado.ok) {
            avisoCelular("Listo, la foto ya está en la PC. Podés tomar otra.");
        } else if (resultado.error === "grande") {
            avisoCelular("La foto pesa más de lo que el túnel acepta. Probá otra vez.");
        } else if (resultado.error === "limite") {
            avisoCelular("La sesión alcanzó el límite de archivos. Pedile a la PC un código nuevo.");
        } else if (resultado.error === "sin-pc" || resultado.error === "sin-sesion") {
            avisoCelular("La sesión ya no está disponible. Volvé a escanear el código de la PC.");
        } else {
            avisoCelular("No se pudo subir la foto. Intentá otra vez.");
        }
    } catch (error) {
        if (error && error.motivo === "limite") {
            avisoCelular("La sesión alcanzó el límite de archivos. Pedile a la PC un código nuevo.");
        } else {
            avisoCelular("La PC no abrió la foto. Probá otra vez.");
        }
    } finally {
        boton.disabled = false;
    }
}

function arrancarComoEmisor(codigo) {
    codigoActual = codigo;
    tokenEmisor = null;
    reintentosEmisor = 0;
    el("pantalla-pc").hidden = true;
    el("pantalla-celular").hidden = false;
    avisoCelular("Activá la cámara y tomá la foto: aparece en la pantalla de la PC.");
    conectarComoEmisor(codigo);
}

function arrancar() {
    // En modo documentos manda la otra pantalla: esta queda quieta.
    if (MODO === "documentos") return;
    const codigo = new URLSearchParams(location.search).get("s");
    if (codigo) arrancarComoEmisor(codigo);
    else arrancarComoPc();
}

document.addEventListener("DOMContentLoaded", () => {
    el("btn-guardar").addEventListener("click", guardarFoto);
    el("btn-borrar").addEventListener("click", borrarFoto);
    el("btn-activar-camara").addEventListener("click", activarCamara);
    el("btn-disparar").addEventListener("click", disparar);
    el("btn-zoom-menos").addEventListener("click", () => moverZoom(-1));
    el("btn-zoom-mas").addEventListener("click", () => moverZoom(1));
    el("zoom-barra").addEventListener("input", () => setZoom(Number(el("zoom-barra").value)));
    el("btn-linterna").addEventListener("click", alternarLinterna);

    // Última red: si lo que llegó no se puede mostrar, no se deja un cuadro
    // roto con botón de guardar. (El Worker ya filtra por los dos primeros
    // bytes, así que esto es para lo imprevisible.)
    el("foto").addEventListener("error", () => {
        if (!urlFoto) return;
        borrarFoto();
        textoDeEstado = "Llegó algo que no se pudo mostrar";
        pintarEscenario();
    });

    arrancar();
});
