import { z } from "zod";

/**
 * Registro asistido (S-53). El cuerpo es una unión discriminada estricta: campos extra,
 * acciones desconocidas o UUID mal formados se rechazan antes de llegar a la RPC.
 */
export const esquemaRegistroAsistido = z.discriminatedUnion("accion", [
  z.strictObject({ accion: z.literal("entrada"), zona_id: z.uuid(), solicitud_id: z.uuid() }),
  z.strictObject({ accion: z.literal("salida"), visita_id: z.uuid() }),
]);
export type SolicitudRegistroAsistido = z.infer<typeof esquemaRegistroAsistido>;

/** Lista cerrada de resultados que pueden devolver las RPC asistidas. */
export const RESULTADOS_ASISTIDOS = [
  "entrada_ok", "salida_ok", "zona_inexistente", "zona_inactiva", "fuera_horario", "sin_visita_abierta",
] as const;
export const esquemaResultadoAsistido = z.enum(RESULTADOS_ASISTIDOS);
export type ResultadoAsistido = z.infer<typeof esquemaResultadoAsistido>;

/** Fila que devuelve la RPC (función que retorna una tabla de una fila). */
export const esquemaFilaRpcAsistida = z.object({
  resultado: esquemaResultadoAsistido,
  hora: z.string().nullable(),
  visita_id: z.uuid().nullable().optional(),
});

/** Respuesta JSON del endpoint, validada también en el navegador (falla cerrada). */
export const esquemaRespuestaAsistida = z.object({
  resultado: esquemaResultadoAsistido,
  hora: z.string().nullable(),
});
