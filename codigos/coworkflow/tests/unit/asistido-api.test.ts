import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { SesionActual } from "@/lib/auth/session";
const estado = vi.hoisted(() => ({ sesion: null as SesionActual | null, permitido: true, rpc: vi.fn() }));
vi.mock("server-only",()=>({}));
vi.mock("@/lib/auth/session",()=>({ obtenerSesionVerificada:async()=>estado.sesion }));
vi.mock("@/lib/rate-limit",()=>({ limitarPorIp:async()=>({permitido:estado.permitido}),limitarPorUsuario:async()=>({permitido:estado.permitido}) }));
vi.mock("@/lib/supabase/server",()=>({ crearClienteServidor:async()=>({rpc:estado.rpc}) }));
import { POST } from "@/app/api/admin/asistido/route";
import { etiquetaSalidaAsistida, horaAsistida, mensajeErrorAsistido, PRESENTACION_ASISTIDA } from "@/lib/dominio/asistido";
import { RESULTADOS_ASISTIDOS } from "@/lib/validacion/asistido";

const admin: SesionActual = { usuario:{id:"test",email:null},perfil:{id:"test",rol:"admin",consentimiento_at:null,consentimiento_version:null} };
const zona = "11111111-1111-4111-8111-111111111111";
const solicitud = "22222222-2222-4222-8222-222222222222";
const visita = "33333333-3333-4333-8333-333333333333";
const entrada = { accion:"entrada", zona_id:zona, solicitud_id:solicitud };
function enviar(cuerpo: unknown = entrada, { origen = "http://localhost", tipo = "application/json" } = {}) {
  return POST(new NextRequest("http://localhost/api/admin/asistido",{method:"POST",headers:{origin:origen,"content-type":tipo},body:typeof cuerpo==="string"?cuerpo:JSON.stringify(cuerpo)}));
}
beforeEach(()=>{
  estado.sesion=admin;estado.permitido=true;
  estado.rpc.mockReset().mockResolvedValue({data:[{resultado:"entrada_ok",visita_id:visita,hora:"2026-12-07T13:32:00Z"}],error:null});
});

describe("registro asistido HTTP",()=>{
  it("rechaza anónimos y usuarios comunes sin llamar a la RPC",async()=>{
    estado.sesion=null; expect((await enviar()).status).toBe(401);
    estado.sesion={...admin,perfil:{...admin.perfil!,rol:"usuario"}}; expect((await enviar()).status).toBe(403);
    expect(estado.rpc).not.toHaveBeenCalled();
  });
  it("exige mismo origen, JSON, límite y cuerpo pequeño antes de escribir",async()=>{
    expect((await enviar(entrada,{origen:"https://ajeno.invalid"})).status).toBe(403);
    expect((await enviar(entrada,{tipo:"text/plain"})).status).toBe(415);
    expect((await enviar({...entrada,relleno:"x".repeat(2000)})).status).toBe(413);
    estado.permitido=false; expect((await enviar()).status).toBe(429);
    expect(estado.rpc).not.toHaveBeenCalled();
  });
  it("valida el cuerpo de forma estricta",async()=>{
    for (const cuerpo of [
      "{no-json", {accion:"borrar",zona_id:zona}, {...entrada,zona_id:"no-uuid"}, {accion:"entrada",zona_id:zona},
      {...entrada,nombre:"Ana"}, {accion:"salida"}, {accion:"salida",visita_id:visita,user_id:visita},
    ]) expect((await enviar(cuerpo)).status).toBe(400);
    expect(estado.rpc).not.toHaveBeenCalled();
  });
  it("registra entrada y salida con los parámetros exactos y sin caché",async()=>{
    const r=await enviar();
    expect(r.status).toBe(200); expect(r.headers.get("cache-control")).toBe("private, no-store");
    expect(await r.json()).toEqual({resultado:"entrada_ok",hora:"2026-12-07T13:32:00Z"});
    expect(estado.rpc).toHaveBeenCalledWith("registrar_entrada_asistida",{p_zona_id:zona,p_solicitud:solicitud});
    estado.rpc.mockResolvedValue({data:[{resultado:"salida_ok",hora:"2026-12-07T15:00:00Z"}],error:null});
    expect((await enviar({accion:"salida",visita_id:visita})).status).toBe(200);
    expect(estado.rpc).toHaveBeenLastCalledWith("registrar_salida_asistida",{p_visita_id:visita});
  });
  it("traduce reglas de negocio y errores de la base, y falla cerrada ante lo desconocido",async()=>{
    for (const [resultado,status] of [["fuera_horario",409],["zona_inactiva",409],["sin_visita_abierta",409],["zona_inexistente",404]] as const) {
      estado.rpc.mockResolvedValue({data:[{resultado,hora:null}],error:null});
      const r=await enviar(); expect(r.status).toBe(status); expect((await r.json()).resultado).toBe(resultado);
    }
    estado.rpc.mockResolvedValue({data:null,error:{code:"42501"}}); expect((await enviar()).status).toBe(403);
    estado.rpc.mockResolvedValue({data:null,error:{code:"22023"}}); expect((await enviar()).status).toBe(400);
    estado.rpc.mockResolvedValue({data:null,error:{code:"XX000"}}); expect((await enviar()).status).toBe(500);
    estado.rpc.mockResolvedValue({data:[{resultado:"entrada_inventada",hora:null}],error:null}); expect((await enviar()).status).toBe(500);
    estado.rpc.mockResolvedValue({data:[],error:null}); expect((await enviar()).status).toBe(500);
    estado.rpc.mockRejectedValue(new Error("red")); expect((await enviar()).status).toBe(503);
  });
});

describe("presentación del registro asistido",()=>{
  it("cubre todos los resultados y solo dos son éxito",()=>{
    expect(Object.keys(PRESENTACION_ASISTIDA).sort()).toEqual([...RESULTADOS_ASISTIDOS].sort());
    expect(RESULTADOS_ASISTIDOS.filter((r)=>PRESENTACION_ASISTIDA[r].exito)).toEqual(["entrada_ok","salida_ok"]);
  });
  it("formatea la hora en la zona y no inventa valores",()=>{
    expect(horaAsistida("2026-12-07T13:32:00Z","America/Santiago")).toBe("10:32");
    expect(horaAsistida("2026-12-07T13:32:00Z","UTC")).toBe("13:32");
    expect(horaAsistida(null,"UTC")).toBeNull(); expect(horaAsistida("no-fecha","UTC")).toBeNull();
    expect(horaAsistida("2026-12-07T13:32:00Z","Zona/Inexistente")).toBeNull();
  });
  it("mensajes de error claros y nombre accesible que empieza por el texto visible",()=>{
    expect(mensajeErrorAsistido("sesion_invalida")).toMatch(/sesión expiró/);
    expect(mensajeErrorAsistido("demasiados_intentos")).toMatch(/espera un minuto/);
    expect(mensajeErrorAsistido("__proto__")).toMatch(/No se pudo registrar/);
    expect(mensajeErrorAsistido(42)).toMatch(/No se pudo registrar/);
    expect(etiquetaSalidaAsistida("10:32","Cowork")).toBe("Registrar salida, visita con entrada a las 10:32 en Cowork");
  });
});
