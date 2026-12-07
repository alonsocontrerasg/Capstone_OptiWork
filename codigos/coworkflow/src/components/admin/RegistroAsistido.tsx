"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { VisitaAsistidaAbierta } from "@/lib/admin/datos";
import { etiquetaSalidaAsistida, horaAsistida, mensajeErrorAsistido, PRESENTACION_ASISTIDA } from "@/lib/dominio/asistido";
import { esquemaRespuestaAsistida, type SolicitudRegistroAsistido } from "@/lib/validacion/asistido";

type ZonaAsistida = { id: string; nombre: string; timezone: string; activa: boolean };
type Mensaje = { texto: string; error: boolean } | null;

/**
 * Registro asistido de visitas anónimas (S-53): para personas que no pueden escanear el QR.
 * Solo envía la zona y una clave de idempotencia (entrada) o el id de la visita (salida).
 */
export function RegistroAsistido({ zonas, visitas }: { zonas: ZonaAsistida[]; visitas: VisitaAsistidaAbierta[] }) {
  const router = useRouter();
  const activas = zonas.filter((z) => z.activa);
  const [zonaId, setZonaId] = useState(activas[0]?.id ?? "");
  const [pendiente, setPendiente] = useState<string | null>(null);
  const [mensaje, setMensaje] = useState<Mensaje>(null);
  const aviso = useRef<HTMLParagraphElement>(null);
  // Candado síncrono: `pendiente` es estado de React y no cambia hasta el siguiente render, así
  // que dos clics en la misma tarea pasarían ambos (cada uno con otro solicitud_id). El ref sí
  // se ve al instante. `pendiente` se mantiene solo para la interfaz.
  const enCurso = useRef(false);
  const porId = new Map(zonas.map((z) => [z.id, z]));

  async function enviar(solicitud: SolicitudRegistroAsistido, clave: string) {
    if (enCurso.current) return;
    enCurso.current = true;
    setPendiente(clave); setMensaje(null);
    const zona = porId.get(solicitud.accion === "entrada" ? solicitud.zona_id
      : visitas.find((v) => v.id === solicitud.visita_id)?.zona_id ?? "");
    let siguiente: Mensaje;
    try {
      const respuesta = await fetch("/api/admin/asistido", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(solicitud) });
      const cuerpo: unknown = await respuesta.json().catch(() => null);
      const valido = esquemaRespuestaAsistida.safeParse(cuerpo);
      if (valido.success) {
        const p = PRESENTACION_ASISTIDA[valido.data.resultado];
        const hora = horaAsistida(valido.data.hora, zona?.timezone ?? "America/Santiago");
        siguiente = { error: !p.exito,
          texto: p.exito ? `${p.mensaje}${hora ? ` a las ${hora}` : ""}${zona ? ` en ${zona.nombre}` : ""}.` : p.mensaje };
        if (p.exito || valido.data.resultado === "sin_visita_abierta") router.refresh();
      } else {
        const codigo = cuerpo && typeof cuerpo === "object" && "error" in cuerpo ? cuerpo.error : null;
        siguiente = { error: true, texto: mensajeErrorAsistido(codigo) };
      }
    } catch {
      siguiente = { error: true, texto: mensajeErrorAsistido(null) };
    } finally { enCurso.current = false; setPendiente(null); }
    setMensaje(siguiente);
    // El botón de salida desaparece al refrescar: el foco va al mensaje para no perderse.
    requestAnimationFrame(() => aviso.current?.focus());
  }

  return (
    <div className="tarjeta space-y-5">
      <p className="text-sm text-tenue">Para personas que no pueden escanear el QR. La visita es anónima: no se guarda nombre, correo ni cuenta; solo la zona, las horas y qué administrador la marcó. Suma al contador como cualquier entrada.</p>
      {activas.length === 0 ? <p>No hay zonas activas: no se pueden registrar entradas.</p> : (
        <div className="grid gap-3 sm:flex sm:flex-wrap sm:items-end">
          {activas.length > 1 && <label className="flex min-w-0 flex-col gap-1 text-sm font-medium sm:max-w-80">Zona
            <select value={zonaId} onChange={(e) => setZonaId(e.target.value)} disabled={Boolean(pendiente)}
              className="foco-marca min-h-11 w-full rounded-xl border border-borde bg-superficie px-2">
              {activas.map((z) => <option key={z.id} value={z.id}>{z.nombre}</option>)}
            </select></label>}
          <button type="button" className="btn-primario min-h-11 w-full sm:w-auto" disabled={Boolean(pendiente) || !zonaId}
            aria-busy={pendiente === "entrada"}
            onClick={() => enviar({ accion: "entrada", zona_id: zonaId, solicitud_id: crypto.randomUUID() }, "entrada")}>
            {pendiente === "entrada" ? "Registrando…" : "Registrar entrada asistida"}
          </button>
        </div>
      )}
      <p ref={aviso} tabIndex={-1} role={mensaje?.error ? "alert" : "status"}
        className={`min-h-5 text-sm outline-none ${mensaje?.error ? "text-lleno-texto" : "text-bajo-texto"}`}>{mensaje?.texto}</p>
      <div>
        <h3 id="visitas-asistidas" className="mb-3 font-semibold">Visitas asistidas abiertas ({visitas.length})</h3>
        {visitas.length === 0 ? <p className="text-sm text-tenue">No hay visitas asistidas abiertas.</p> : (
          <ul aria-labelledby="visitas-asistidas" className="space-y-3">
            {visitas.map((v) => {
              const zona = porId.get(v.zona_id);
              const hora = horaAsistida(v.entrada_at, zona?.timezone ?? "America/Santiago");
              return <li key={v.id} className="flex flex-col gap-3 rounded-xl border border-borde p-3 sm:flex-row sm:items-center sm:justify-between">
                <span className="min-w-0 break-words">Entrada <time dateTime={v.entrada_at} className="font-semibold">{hora ?? "—"}</time>{zona ? ` · ${zona.nombre}` : ""}</span>
                <button type="button" className="btn-secundario min-h-11 w-full shrink-0 whitespace-nowrap sm:w-auto" disabled={Boolean(pendiente)}
                  aria-busy={pendiente === v.id} aria-label={etiquetaSalidaAsistida(hora, zona?.nombre ?? "zona desconocida")}
                  onClick={() => enviar({ accion: "salida", visita_id: v.id }, v.id)}>
                  {pendiente === v.id ? "Registrando…" : "Registrar salida"}
                </button>
              </li>;
            })}
          </ul>
        )}
        <p className="mt-3 text-xs text-tenue">Las visitas olvidadas se cierran solas a las 8 horas o al terminar el horario de la zona. Horas en la zona horaria de cada zona.</p>
      </div>
    </div>
  );
}
