import type { ResultadoAsistido } from "@/lib/validacion/asistido";

/** Presentación y código HTTP de cada resultado del registro asistido (S-53). */
export const PRESENTACION_ASISTIDA: Record<ResultadoAsistido, { exito: boolean; status: number; mensaje: string }> = {
  entrada_ok: { exito: true, status: 200, mensaje: "Entrada asistida registrada" },
  salida_ok: { exito: true, status: 200, mensaje: "Salida asistida registrada" },
  zona_inexistente: { exito: false, status: 404, mensaje: "La zona ya no existe. Recarga la página." },
  zona_inactiva: { exito: false, status: 409, mensaje: "La zona está desactivada: no se pueden registrar marcas." },
  fuera_horario: { exito: false, status: 409, mensaje: "La zona está fuera de horario: no se pueden registrar marcas." },
  sin_visita_abierta: { exito: false, status: 409, mensaje: "Esta visita ya tenía salida registrada." },
};

/** Errores del endpoint (sin pasar por la RPC) traducidos a mensajes para el administrador. */
const MENSAJES_ERROR: Record<string, string> = {
  sesion_invalida: "Tu sesión expiró: vuelve a iniciar sesión.",
  acceso_denegado: "Solo un administrador puede registrar visitas asistidas.",
  demasiados_intentos: "Demasiados intentos; espera un minuto y vuelve a intentarlo.",
  datos_invalidos: "La solicitud no es válida. Recarga la página.",
  origen_invalido: "La solicitud no es válida. Recarga la página.",
};

export function mensajeErrorAsistido(codigo: unknown): string {
  return (typeof codigo === "string" && Object.hasOwn(MENSAJES_ERROR, codigo) && MENSAJES_ERROR[codigo])
    || "No se pudo registrar. Comprueba tu conexión y vuelve a intentarlo.";
}

const FORMATOS_HORA = new Map<string, Intl.DateTimeFormat | null>();

/** Hora local HH:MM de un instante en la zona horaria de la zona; `null` si no es válido. */
export function horaAsistida(instante: string | null, timezone: string): string | null {
  if (!instante) return null;
  const fecha = new Date(instante);
  if (Number.isNaN(fecha.getTime())) return null;
  let formato = FORMATOS_HORA.get(timezone);
  if (formato === undefined) {
    try {
      formato = new Intl.DateTimeFormat("es-CL", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: timezone });
    } catch { formato = null; }
    FORMATOS_HORA.set(timezone, formato);
  }
  return formato ? formato.format(fecha) : null;
}

/** Nombre accesible del botón de salida: empieza por el texto visible (WCAG 2.5.3). */
export function etiquetaSalidaAsistida(hora: string | null, zona: string): string {
  return `Registrar salida, visita con entrada a las ${hora ?? "hora desconocida"} en ${zona}`;
}
