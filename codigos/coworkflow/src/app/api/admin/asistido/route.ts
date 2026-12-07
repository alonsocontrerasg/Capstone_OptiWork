import { NextResponse, type NextRequest } from "next/server";
import { autorizarAdmin, errorAdmin, SIN_CACHE_ADMIN } from "@/lib/admin/http";
import { PRESENTACION_ASISTIDA } from "@/lib/dominio/asistido";
import { peticionDelMismoOrigen } from "@/lib/http/origen";
import { limitarPorIp } from "@/lib/rate-limit";
import { crearClienteServidor } from "@/lib/supabase/server";
import { esquemaFilaRpcAsistida, esquemaRegistroAsistido } from "@/lib/validacion/asistido";

const MAX_CUERPO = 1024;

/**
 * Registro asistido de una visita anónima (S-53). Mismo orden de defensas que la
 * configuración: origen, tipo, límite por IP, tamaño, sesión admin vigente + límite por
 * usuario y zod. La regla de negocio y el rol se vuelven a comprobar en la RPC.
 */
export async function POST(request: NextRequest) {
  if (!peticionDelMismoOrigen(request)) return errorAdmin("origen_invalido", 403);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return errorAdmin("tipo_contenido_invalido", 415);
  }
  try {
    const limite = await limitarPorIp(request, { prefijo: "admin:ip", limite: 60, ventanaSegundos: 60 });
    if (!limite.permitido) return errorAdmin("demasiados_intentos", 429);
    if (Number(request.headers.get("content-length")) > MAX_CUERPO) return errorAdmin("cuerpo_grande", 413);
    const acceso = await autorizarAdmin("asistido", 30);
    if (acceso) return acceso;
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > MAX_CUERPO) return errorAdmin("cuerpo_grande", 413);
    let cuerpo: unknown;
    try { cuerpo = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { return errorAdmin("datos_invalidos", 400); }
    const valido = esquemaRegistroAsistido.safeParse(cuerpo);
    if (!valido.success) return errorAdmin("datos_invalidos", 400);
    const s = valido.data;

    const cliente = await crearClienteServidor();
    const { data, error } = s.accion === "entrada"
      ? await cliente.rpc("registrar_entrada_asistida", { p_zona_id: s.zona_id, p_solicitud: s.solicitud_id })
      : await cliente.rpc("registrar_salida_asistida", { p_visita_id: s.visita_id });
    if (error) {
      if (error.code === "42501") return errorAdmin("acceso_denegado", 403);
      if (error.code === "22023") return errorAdmin("datos_invalidos", 400);
      return errorAdmin("no_se_pudo_registrar", 500);
    }
    // Falla cerrada (S-33): un resultado fuera de la lista cerrada no se presenta como éxito.
    const fila = esquemaFilaRpcAsistida.safeParse(Array.isArray(data) ? data[0] : data);
    if (!fila.success) return errorAdmin("no_se_pudo_registrar", 500);
    const { resultado, hora } = fila.data;
    return NextResponse.json({ resultado, hora },
      { status: PRESENTACION_ASISTIDA[resultado].status, headers: SIN_CACHE_ADMIN });
  } catch {
    console.error("admin: registro asistido no disponible");
    return errorAdmin("servicio_no_disponible", 503);
  }
}
