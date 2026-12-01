/* =====================================================================
   Túnel — la pantalla de documentos.
   El mostrador (sin `?s=`) muestra el QR y la lista de lo que llega; el
   cliente (con `?s=` y `m=documentos`) elige archivos y los manda.
   El motor vive en `nucleo.js`; acá está solo esta pantalla.
   ===================================================================== */

// El mismo tope que aplica el Worker, repetido a propósito: son dos despliegues
// distintos y no hay build que comparta el número.
var MAX_ARCHIVO_BYTES = 50 * 1024 * 1024;

// Cuántos archivos por sesión. El Worker corta en 20 y el mostrador también: si
// acá se dejaran elegir 30, la mitad se caería sola y sin explicación.
var MAX_ELEGIDOS = 20;

var codigoActual = null;
var socketDoc = null;
var tokenDoc = null;
var clienteConectado = false;
var recibidos = new Map(); // id → { nombre, tipo, bytes, pieza, piezas, blob, url, estado, … }
// El frame binario que sigue a un aviso `pieza` es la pieza anunciada. Hay uno
// por transporte: el WebSocket y el canal de datos pueden cruzarse.
// El archivo que se está mandando, para poder retomarlo si se corta.
var enCurso = null;
var esperandoListoDoc = null;
// Lo que se recibió en la sesión: vive en la memoria del navegador.
var bytesEnSesion = 0;
var elegidos = [];
var seleccionado = null;
var intentosDoc = 0;
var limpiezaMs = 10 * 60 * 1000;
var pararLatidoDocs = null;

// Si el teléfono no puede mantener la pantalla despierta, se avisa: con la
// pantalla bloqueada, una transferencia directa se corta a la mitad.
var avisoPantalla = typeof navigator !== "undefined" && navigator.wakeLock
    ? ""
    : " (no bloquees la pantalla hasta que termine)";

/* ------------------------------------------------------------ el mostrador */

function pintarEscenarioDocs() {
    const hay = recibidos.size > 0;
    el("bloque-lista").hidden = !hay;
    el("bloque-libre-docs").hidden = dormida || hay || clienteConectado;
    el("bloque-espera-docs").hidden = dormida || hay || !clienteConectado;
    el("estado-texto").textContent = dormida ? "Sesión terminada" : (
        clienteConectado ? "Cliente conectado" : "Esperando conexión"
    );
    el("estado").classList.toggle("esta-conectado", !dormida && (clienteConectado || hay));
}

function alMensajeMostrador(mensaje) {
    if (mensaje.type === "bienvenida") {
        tokenDoc = mensaje.token;
        return;
    }
    if (mensaje.type === "estado") {
        clienteConectado = !!mensaje.emisor;
        if (!clienteConectado) {
            for (const fila of recibidos.values()) {
                if (fila.estado === "bajando") fila.ultimoMovimiento = Date.now();
            }
        }
        pintarEscenarioDocs();
        return;
    }
    if (mensaje.type === "item") {
        agregarItem(mensaje);
        bajarItem(mensaje);
        return;
    }
    if (mensaje.type === "item-error") {
        marcarItem(mensaje.id, "error");
        return;
    }
    if (mensaje.type === "progreso") {
        marcarProgreso(mensaje);
    }
}

// En modo documentos el que manda es esta pantalla: los bloques de fotos se
// quedan escondidos y aparecen los suyos.
function prepararPantallaDocs() {
    el("bloque-foto").hidden = true;
    el("bloque-libre").hidden = true;
    el("bloque-espera").hidden = true;

    // El texto del mostrador no puede hablar de fotos cuando el que está delante
    // es un cliente.
    el("titulo-pc").textContent = "Recibí lo que te mande el cliente";
    document.title = "Túnel · documentos";
    el("rotulo").textContent = "Túnel · documentos";
}

async function arrancarMostrador() {
    el("pantalla-pc").hidden = false;
    el("pantalla-cliente").hidden = true;
    mostrarQrVivo();
    prepararPantallaDocs();
    pintarEscenarioDocs();
    intentosDoc = 0;

    const almacen = almacenDeSesion();
    const recordada = leerSesionGuardada(almacen, Date.now(), VIDA_SESION_MS, "documentos");

    // Recarga con la sesión todavía viva: se reusa el código en vez de crear
    // otro Durable Object (cada sesión cuesta duración aunque no mueva bytes).
    if (recordada) {
        codigoActual = recordada;
        mostrarCodigoDocs();
        conectarMostrador();
        return;
    }

    try {
        codigoActual = await crearSesion("documentos");
    } catch (error) {
        atenderSinSesion(error, arrancarMostrador, (texto) => {
            el("estado-texto").textContent = texto;
        });
        return;
    }

    intentosSinSesion = 0;
    causaSinSesion = null;
    guardarSesion(almacen, codigoActual, Date.now(), "documentos");
    mostrarCodigoDocs();
    conectarMostrador();
}

function mostrarCodigoDocs() {
    const urlCliente = urlEmisor(codigoActual, "documentos");
    el("codigo").textContent = codigoActual;
    el("qr-url").textContent = "¿No lee el código? Escribe esta dirección en el celular: " + urlCliente;
    dibujarQr(urlCliente);
}

function conectarMostrador() {
    if (socketDoc) {
        socketDoc.onclose = null;
        socketDoc.close();
    }

    socketDoc = abrirSocket(codigoActual, "pc", (mensaje) => {
        // La sesión guardada envejece con la actividad, igual que el TTL del
        // servidor: así una recarga durante una transferencia no la pierde.
        tocarSesionGuardada(almacenDeSesion(), Date.now());
        alMensajeMostrador(mensaje);
    });
    socketDoc.onopen = () => {
        intentosDoc = 0;
        pararLatidoDocs = conIntervaloDeLatido(() => {
            if (document.visibilityState === "visible" && socketDoc && socketDoc.readyState === WebSocket.OPEN) {
                socketDoc.send(JSON.stringify({ type: "latido" }));
            }
        });
    };
    socketDoc.onclose = (evento) => {
        if (pararLatidoDocs) {
            pararLatidoDocs();
            pararLatidoDocs = null;
        }
        // Lo que quedó a medias no se deja como fantasma: si el que mandaba se
        // fue, esas filas no van a terminar nunca.
        for (const fila of recibidos.values()) {
            if (fila.estado !== "listo") fila.estado = "error";
        }
        pintarLista();

        el("estado").classList.remove("esta-conectado");

        if (evento.code === 4004 || decidirCierre(evento.code, intentosDoc, 1) === "dormir") {
            dormirSesionDocs();
            return;
        }

        intentosDoc = 1;
        el("estado-texto").textContent = "Sin conexión, reintentando";
        setTimeout(conectarMostrador, 1500);
    };
}

function dormirSesionDocs() {
    intentosDoc = 0;
    if (pararLatidoDocs) {
        pararLatidoDocs();
        pararLatidoDocs = null;
    }
    clienteConectado = false;
    if (socketDoc) {
        socketDoc.onclose = null;
        socketDoc.close();
        socketDoc = null;
    }
    olvidarSesion(almacenDeSesion());
    mostrarDormida();
    pintarEscenarioDocs();
}

function agregarItem(mensaje) {
    if (recibidos.has(mensaje.id)) return;

    // La PC no cree los números del anuncio: con un `bytes` inventado, la lista
    // se puede colgar armando millones de piezas.
    const bytes = Number(mensaje.bytes);
    if (!Number.isFinite(bytes) || bytes <= 0 || bytes > MAX_ARCHIVO_BYTES) {
        avisoMostrador("Se rechazó un archivo fuera de lo permitido.");
        return;
    }
    if (recibidos.size >= 20) {
        avisoMostrador("Se rechazó un archivo fuera de lo permitido.");
        return;
    }

    const fila = {
        id: mensaje.id,
        nombre: mensaje.nombre,
        tipo: mensaje.tipo,
        bytes,
        pieza: PIEZA_BYTES,
        piezas: new Map(),
        bytesRecibidos: 0,
        blob: null,
        url: null,
        estado: "bajando",
        progreso: 0,
        bajando: false,
        creadoEn: Date.now(),
        ultimoMovimiento: Date.now(),
        reloj: null,
    };
    fila.reloj = setTimeout(() => borrarItem(mensaje.id), limpiezaMs);
    recibidos.set(mensaje.id, fila);

    pintarLista();
    pintarEscenarioDocs();
}

// La PC abre la bajada HTTP y arma el Blob. Si se corta, la fila queda en
// error y el celular recibe el último byte recibido para reanudar.
function bajarItem(mensaje) {
    const fila = recibidos.get(mensaje.id);
    if (!fila || !tokenDoc || fila.bajando) return;
    fila.bajando = true;

    bajarArchivo({
        codigo: codigoActual,
        id: mensaje.id,
        token: tokenDoc,
        desde: fila.bytesRecibidos || 0,
        onProgreso: (recibidos, total) => {
            fila.bytesRecibidos = recibidos;
            fila.progreso = total ? Math.min(99, Math.round((recibidos / total) * 100)) : null;
            fila.ultimoMovimiento = Date.now();
            pintarLista();
        },
    }).then((resultado) => {
        if (!resultado.ok) {
            if (resultado.error === "rango" && Number.isFinite(resultado.recibidos) && !fila.reintentado) {
                fila.reintentado = true;
                fila.bytesRecibidos = resultado.recibidos;
                fila.bajando = false;
                return bajarItem(mensaje);
            }
            fila.bajando = false;
            fila.estado = "error";
            avisoMostrador("Se cortó la bajada de «" + fila.nombre + "».");
            pintarLista();
            mandarSenal({
                type: "item-error",
                id: mensaje.id,
                motivo: resultado.error,
                desde: fila.bytesRecibidos || 0,
            });
            return;
        }

        fila.bajando = false;
        fila.blob = resultado.blob;
        fila.url = URL.createObjectURL(resultado.blob);
        fila.estado = "listo";
        fila.progreso = 100;
        fila.bytesRecibidos = resultado.bytes;
        clearTimeout(fila.reloj);
        fila.reloj = setTimeout(() => borrarItem(mensaje.id), limpiezaMs);
        bytesEnSesion += fila.bytes;
        pintarLista();
        pintarEscenarioDocs();
        mandarSenal({ type: "item-ok", id: mensaje.id });
    }).catch(() => {
        fila.bajando = false;
        fila.estado = "error";
        pintarLista();
        mandarSenal({
            type: "item-error",
            id: mensaje.id,
            motivo: "red",
            desde: fila.bytesRecibidos || 0,
        });
    });
}

function marcarItem(id, estado) {
    const fila = recibidos.get(id);
    if (!fila) return;
    if (fila.estado === "listo" && estado !== "listo") return;
    fila.estado = estado;
    pintarLista();
    if (seleccionado === id) pintarVista();
}

function avisoMostrador(texto) {
    el("aviso-mostrador").textContent = texto ?? "";
    clearTimeout(avisoMostrador.reloj);
    avisoMostrador.reloj = setTimeout(() => {
        el("aviso-mostrador").textContent = "";
    }, 6000);
}

function marcarProgreso(mensaje) {
    const fila = recibidos.get(mensaje.id);
    if (!fila) return;
    fila.ultimoMovimiento = Date.now();
    fila.progreso = mensaje.total ? Math.round((mensaje.recibidos / mensaje.total) * 100) : null;
    pintarLista();
}

// Cada tanto se mira si algo quedó parado: un celular que se duerme o pierde
// señal no avisa, y la fila no puede quedarse en un porcentaje para siempre.
setInterval(() => {
    const ahora = Date.now();
    let cambio = false;
    for (const fila of recibidos.values()) {
        if (fila.estado === "listo" || fila.estado === "error") continue;
        if (ahora - fila.ultimoMovimiento > 45000) {
            fila.estado = "error";
            cambio = true;
        }
    }
    if (cambio) {
        pintarLista();
        avisoMostrador("Algo se quedó a medias: probá que el cliente lo mande otra vez.");
    }
}, 5000);

function borrarItem(id) {
    const fila = recibidos.get(id);
    if (!fila) return;
    clearTimeout(fila.reloj);
    if (fila.url) URL.revokeObjectURL(fila.url);
    recibidos.delete(id);
    if (seleccionado === id) {
        seleccionado = null;
        pintarVista();
    }
    pintarLista();
    pintarEscenarioDocs();
}

function seleccionarItem(id) {
    seleccionado = id;
    pintarLista();
    pintarVista();
}

function estadoLegible(fila) {
    if (fila.estado === "listo") return "recibido";
    if (fila.estado === "error") return "se cortó";
    if (fila.estado === "bajando") return "bajando…";
    if (fila.progreso !== null) return fila.progreso + "%";
    return "esperando";
}

function pintarLista() {
    const contenedor = el("lista-recibidos");
    contenedor.textContent = ""; // se rehace entero: son pocos

    for (const fila of recibidos.values()) {
        const div = document.createElement("div");
        div.className = "tunel-fila" + (fila.id === seleccionado ? " tunel-fila-elegida" : "");

        const info = document.createElement("div");
        info.className = "tunel-fila-info";
        const nombre = document.createElement("p");
        nombre.className = "tunel-fila-nombre";
        nombre.textContent = fila.nombre; // texto, nunca HTML: el nombre lo pone el cliente
        const detalle = document.createElement("p");
        detalle.className = "tunel-fila-detalle";
        detalle.textContent = formatearBytes(fila.bytes) + " · " + estadoLegible(fila);
        info.appendChild(nombre);
        info.appendChild(detalle);

        const botones = document.createElement("div");
        botones.className = "tunel-fila-botones";

        const guardar = document.createElement("button");
        guardar.className = "tunel-btn tunel-btn-rojo";
        guardar.type = "button";
        guardar.textContent = "Guardar";
        guardar.disabled = !fila.blob;
        guardar.addEventListener("click", (evento) => {
            evento.stopPropagation();
            guardarItem(fila.id);
        });

        const borrar = document.createElement("button");
        borrar.className = "tunel-btn";
        borrar.type = "button";
        borrar.textContent = "Borrar";
        borrar.addEventListener("click", (evento) => {
            evento.stopPropagation();
            borrarItem(fila.id);
        });

        botones.appendChild(guardar);
        botones.appendChild(borrar);
        div.appendChild(info);
        div.appendChild(botones);
        div.addEventListener("click", () => seleccionarItem(fila.id));
        contenedor.appendChild(div);
    }
}

// El aviso de que no se puede mostrar algo en pantalla, pero sí guardar.
function notaSinVisor(caja) {
    const nota = document.createElement("p");
    nota.className = "tunel-nota";
    nota.textContent = "Este tipo no se puede mostrar acá, pero se puede guardar.";
    caja.appendChild(nota);
}

function pintarVista() {
    const caja = el("vista-item");
    caja.textContent = "";
    caja.hidden = true;

    const fila = seleccionado ? recibidos.get(seleccionado) : null;
    if (!fila || !fila.url) return;

    if ((fila.tipo || "").startsWith("image/")) {
        const imagen = document.createElement("img");
        imagen.src = fila.url;
        imagen.alt = fila.nombre;
        caja.appendChild(imagen);
    } else if (fila.tipo === "application/pdf") {
        const marco = document.createElement("iframe");
        marco.src = fila.url;
        marco.title = fila.nombre;
        caja.appendChild(marco);
    } else if ((fila.tipo || "").startsWith("video/")) {
        // Un .mov HEVC de iPhone no lo decodifica Chrome ni Windows: si el
        // navegador dice que no puede, se avisa en vez de dejar un reproductor
        // negro. El archivo se guarda igual.
        const prueba = document.createElement("video");
        if (!prueba.canPlayType(fila.tipo)) {
            notaSinVisor(caja);
        } else {
            const video = document.createElement("video");
            video.controls = true;
            video.src = fila.url;
            video.addEventListener("error", () => {
                caja.textContent = "";
                notaSinVisor(caja);
            });
            caja.appendChild(video);
        }
    } else {
        notaSinVisor(caja);
    }
    caja.hidden = false;
}

function guardarItem(id) {
    const fila = recibidos.get(id);
    if (!fila || !fila.blob) return;
    guardarBlob(fila.blob, fila.nombre);
}

/* -------------------------------------------------------------- el cliente */

function avisoCliente(texto) {
    el("aviso-cliente").textContent = texto ?? "";
}

// El control y la pantalla comparten estas señales. La vigilia evita que el
// teléfono se duerma a mitad de una transferencia.
var relojVigilia = null;

function mandarSenal(mensaje) {
    if (socketDoc && socketDoc.readyState === WebSocket.OPEN) {
        socketDoc.send(JSON.stringify(mensaje));
    }
}

async function mantenerDespierta() {
    try {
        if (typeof navigator !== "undefined" && navigator.wakeLock) {
            relojVigilia = await navigator.wakeLock.request("screen");
        }
    } catch {
        // En iPhone no existe: se avisa abajo.
    }
}

function soltarVigilia() {
    try {
        relojVigilia?.release();
    } catch {}
    relojVigilia = null;
}

// El navegador no siempre sabe el tipo de un archivo: si no lo dice, se deduce
// por la extensión, que es lo único que queda.
function tipoDeArchivo(archivo) {
    if (archivo.type) return archivo.type;
    const nombre = (archivo.name || "").toLowerCase();
    if (nombre.endsWith(".pdf")) return "application/pdf";
    if (nombre.endsWith(".docx")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    if (nombre.endsWith(".png")) return "image/png";
    if (nombre.endsWith(".jpg") || nombre.endsWith(".jpeg")) return "image/jpeg";
    return "";
}

// Cada vuelta del selector suma a lo que ya había: en el celular las cosas están
// repartidas —una foto en la cámara, un PDF en descargas— y elegir de nuevo no
// puede borrar la elección anterior.
function elegirArchivos(lista) {
    const nuevos = [...lista].map((archivo) => ({
        archivo,
        nombre: archivo.name,
        ultimo: archivo.lastModified,
        tipo: tipoDeArchivo(archivo),
        bytes: archivo.size,
    }));

    const suma = sumarElegidos(elegidos, nuevos, MAX_ELEGIDOS);
    elegidos = suma.lista;

    if (suma.sobrantes) {
        avisoCliente(
            "El túnel acepta hasta " + MAX_ELEGIDOS + " archivos por vez: " +
            suma.sobrantes + (suma.sobrantes === 1 ? " quedó afuera." : " quedaron afuera.")
        );
    } else if (suma.repetidos && !suma.agregados) {
        avisoCliente("Ese archivo ya estaba en la lista.");
    } else {
        avisoCliente(
            "En la lista hay " + elegidos.length +
            (elegidos.length === 1 ? " archivo" : " archivos") +
            ". Tocá Enviar cuando estén todos."
        );
    }

    pintarElegidos();
}

function pintarElegidos() {
    const contenedor = el("lista-elegidos");
    contenedor.textContent = "";

    elegidos.forEach((item, indice) => {
        const li = document.createElement("li");
        li.className = "tunel-elegido";

        const nombre = document.createElement("span");
        nombre.textContent = item.nombre;

        const tamano = document.createElement("span");
        tamano.className = "tunel-elegido-tamano";
        tamano.textContent = formatearBytes(item.bytes);

        const quitar = document.createElement("button");
        quitar.type = "button";
        quitar.className = "tunel-elegido-quitar";
        quitar.textContent = "✕";
        quitar.setAttribute("aria-label", "Sacar " + item.nombre);
        quitar.addEventListener("click", () => {
            elegidos.splice(indice, 1);
            pintarElegidos();
        });

        li.appendChild(nombre);
        li.appendChild(tamano);
        li.appendChild(quitar);
        contenedor.appendChild(li);
    });

    el("btn-enviar").disabled = elegidos.length === 0 || !tokenDoc;
    // El botón dice lo que hace: mientras haya algo en la lista, suma.
    el("btn-elegir").textContent = elegidos.length ? "Agregar más archivos" : "Elegir archivos";
}

/* -------------------------------------------------------------- el envío */

async function enviarElegidos() {
    const boton = el("btn-enviar");
    boton.disabled = true;
    await mantenerDespierta();

    let enviados = 0;
    let intentados = 0;

    for (const item of elegidos) {
        // Se mira antes de empezar: lo que no puede entrar no se manda.
        if (!item.bytes) {
            avisoCliente("«" + item.nombre + "» está vacío.");
            continue;
        }
        if (item.bytes > MAX_ARCHIVO_BYTES) {
            avisoCliente("«" + item.nombre + "» pesa más de lo que el túnel acepta.");
            continue;
        }
        if (!item.tipo) {
            avisoCliente("«" + item.nombre + "» no es de un tipo que el túnel acepte.");
            continue;
        }

        intentados++;
        avisoCliente("Mandando «" + item.nombre + "»…" + avisoPantalla);

        if (await mandarItem(item)) enviados++;
    }

    soltarVigilia();

    if (intentados > 0 && enviados === intentados) {
        avisoCliente(
            "Listo: " + enviados + (enviados === 1 ? " archivo ya está" : " archivos ya están") +
            " en la computadora."
        );
        elegidos = [];
        el("input-archivos").value = "";
    }
    // Con o sin éxito, el botón vuelve a su estado real: si quedaron archivos,
    // se pueden reintentar sin recargar la página.
    pintarElegidos();
}

// El id lo pone el celular y viaja en los dos caminos: así un archivo es una
// sola fila, vaya por donde vaya.
function anunciar(item) {
    // El id se conserva entre reintentos: si la fila sigue en la PC, tocar Enviar
    // otra vez sigue desde donde quedó en vez de empezar de cero.
    if (!item.id) item.id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())).slice(0, 16);
    mandarSenal({
        type: "item",
        id: item.id,
        nombre: item.nombre,
        tipo: item.tipo,
        bytes: item.bytes,
        pieza: PIEZA_BYTES,
        total: piezasDe(item.bytes, PIEZA_BYTES).cantidad,
    });
}

function mensajeDeError(resultado, item) {
    if (resultado.error === "grande") return "«" + item.nombre + "» no entra por el túnel.";
    if (resultado.error === "tipo") return "«" + item.nombre + "» no es de un tipo que el túnel acepte.";
    if (resultado.error === "limite") return "La sesión alcanzó el límite de archivos.";
    if (resultado.error === "sin-pc" || resultado.error === "sin-sesion") {
        return "La computadora se desconectó. Probá de nuevo cuando esté.";
    }
    return "No se pudo mandar «" + item.nombre + "». Probá otra vez.";
}

// Manda un archivo por HTTP: anuncia, espera que la PC abra la bajada y sube.
async function mandarItem(item) {
    enCurso = item;
    item.desde = item.desde || 0;
    anunciar(item);

    try {
        await esperarListoDoc(item.id);
    } catch (error) {
        enCurso = null;
        if (error && error.motivo === "limite") {
            avisoCliente("La sesión alcanzó el límite de archivos.");
        } else {
            avisoCliente("La PC no abrió «" + item.nombre + "». Probá otra vez.");
        }
        return false;
    }

    avisoCliente("Mandando «" + item.nombre + "»…" + avisoPantalla);
    const resultado = await subirArchivo({
        codigo: codigoActual,
        token: tokenDoc,
        id: item.id,
        nombre: item.nombre,
        tipo: item.tipo,
        bytes: item.bytes,
        desde: item.desde,
        archivo: item.archivo,
        onProgreso: (recibidos) => {
            item.desde = recibidos;
        },
    });

    if (!resultado.ok && Number.isFinite(resultado.desde) && resultado.desde > item.desde && !item.reintentado) {
        item.reintentado = true;
        item.desde = resultado.desde;
        return mandarItem(item);
    }

    enCurso = null;
    if (resultado.ok) return true;
    avisoCliente(mensajeDeError(resultado, item));
    return false;
}

// La PC abre la bajada y el servidor manda "listo"; recién ahí se sube.
function esperarListoDoc(id) {
    return new Promise((resolver, rechazar) => {
        if (esperandoListoDoc) {
            clearTimeout(esperandoListoDoc.reloj);
            esperandoListoDoc.rechazar(new Error("sin-pc"));
        }
        const reloj = setTimeout(() => {
            if (esperandoListoDoc && esperandoListoDoc.id === id) esperandoListoDoc = null;
            rechazar(new Error("sin-pc"));
        }, 10000);
        esperandoListoDoc = {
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

// El respaldo, con reintentos. Cada intento pregunta a la PC dónde quedó y sigue
// desde ahí: un corte no cuesta el archivo entero.
function arrancarCliente(codigo) {
    el("pantalla-pc").hidden = true;
    el("pantalla-cliente").hidden = false;
    codigoActual = codigo;
    avisoCliente("Elegí los archivos y tocá Enviar. Podés elegir de nuevo para sumar más.");
    conectarCliente(codigo);
}

// El celular puede perder señal y volver: en vez de darlo por perdido, se
// reconecta (unos intentos) y retoma lo que estaba mandando.
var reintentosCliente = 0;

function conectarCliente(codigo) {
    socketDoc = abrirSocket(codigo, "emisor", (mensaje) => {
        if (mensaje.type === "bienvenida") {
            reintentosCliente = 0;
            tokenDoc = mensaje.token;
            pintarElegidos();
            return;
        }
        if (mensaje.type === "listo" && esperandoListoDoc && mensaje.id === esperandoListoDoc.id) {
            esperandoListoDoc.resolver();
            esperandoListoDoc = null;
            return;
        }
        if (mensaje.type === "item-error" && esperandoListoDoc && mensaje.id === esperandoListoDoc.id) {
            const fallo = new Error("item-error");
            fallo.motivo = mensaje.motivo;
            esperandoListoDoc.rechazar(fallo);
            esperandoListoDoc = null;
            return;
        }
        if (mensaje.type === "item-error" && enCurso && mensaje.id === enCurso.id) {
            enCurso.desde = Number(mensaje.desde) || enCurso.desde;
        }
    });

    socketDoc.onclose = (evento) => {
        if (esperandoListoDoc) {
            clearTimeout(esperandoListoDoc.reloj);
            esperandoListoDoc.rechazar(new Error("sin-pc"));
            esperandoListoDoc = null;
        }

        const decision = decidirCierreEmisor(evento.code);
        if (decision === "ocupado") {
            el("btn-elegir").disabled = true;
            el("btn-enviar").disabled = true;
            avisoCliente("Esta sesión ya tiene un cliente conectado. Pedile a la computadora un código nuevo.");
            return;
        }
        if (decision === "terminada") {
            el("btn-elegir").disabled = true;
            el("btn-enviar").disabled = true;
            avisoCliente("La sesión terminó. Pedile a la computadora un código nuevo.");
            return;
        }
        if (decision === "reemplazado") {
            el("btn-elegir").disabled = true;
            el("btn-enviar").disabled = true;
            avisoCliente("Se abrió en otra pestaña.");
            return;
        }

        if (reintentosCliente >= 5) {
            el("btn-elegir").disabled = true;
            el("btn-enviar").disabled = true;
            avisoCliente("La computadora se desconectó. Volvé a escanear el código.");
            return;
        }

        reintentosCliente++;
        avisoCliente("Se cortó la conexión. Reintentando…");
        setTimeout(() => conectarCliente(codigo), 1000 * Math.pow(2, reintentosCliente - 1));
    };
}

/* -------------------------------------------------------------- arranque */

function arrancarDocumentos() {
    el("btn-elegir").addEventListener("click", () => el("input-archivos").click());
    el("input-archivos").addEventListener("change", (evento) => {
        elegirArchivos(evento.target.files);
        // Se limpia para poder volver a elegir el mismo archivo —o el mismo lote—
        // sin que el navegador crea que no cambió nada y no dispare el evento.
        evento.target.value = "";
    });
    el("btn-enviar").addEventListener("click", enviarElegidos);

    const codigo = new URLSearchParams(location.search).get("s");
    if (codigo) arrancarCliente(codigo);
    else arrancarMostrador();
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", arrancarDocumentos);
} else {
    arrancarDocumentos();
}
