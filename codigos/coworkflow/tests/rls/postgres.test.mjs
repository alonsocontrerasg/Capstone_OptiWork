import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, afterAll, describe, it, expect } from "vitest";
import { crearBasePruebas } from "../helpers/postgres.mjs";

let db;
const a = randomUUID(), b = randomUUID(), admin = randomUUID(), zona = randomUUID();
const sa = randomUUID(), sb = randomUUID(), sad = randomUUID();
const horarios = [{ dia_semana: 1, apertura: "08:30", cierre: "18:00" }];
const configuracion = "select public.actualizar_configuracion_zona($1,'Nuevo',120,35,75,true,$2::jsonb)";

beforeAll(async () => { db = await crearBasePruebas(); });
afterAll(async () => { await db?.cerrar(); });
beforeEach(async () => {
  await db.pool.query("truncate auth.users, public.zonas cascade");
  await db.pool.query("insert into auth.users(id) values ($1),($2),($3)", [a, b, admin]);
  await db.pool.query("insert into auth.sessions(id,user_id) values ($1,$2),($3,$4),($5,$6)", [sa,a,sb,b,sad,admin]);
  await db.pool.query("update public.profiles set rol='admin' where id=$1", [admin]);
  await db.pool.query("insert into public.zonas(id,slug,nombre,aforo_max,timezone) values ($1,'prueba','Prueba',100,'UTC')", [zona]);
  await db.pool.query("insert into public.sesiones(user_id,zona_id) values ($1,$3),($2,$3)", [a,b,zona]);
  await db.pool.query("insert into public.eventos_scan(user_id,zona_id,tipo,resultado) values ($1,$3,'entrada','entrada_ok'),($2,$3,'entrada','entrada_ok')", [a,b,zona]);
});

describe("RLS con roles reales de PostgreSQL", () => {
  it("cada usuario solo ve sus sesiones y su perfil; no ve auditoría", async () => {
    for (const [id,sid] of [[a,sa],[b,sb]]) {
      expect((await db.como("authenticated",id,sid,"select user_id from public.sesiones")).rows).toEqual([{ user_id: id }]);
      expect((await db.como("authenticated",id,sid,"select id from public.profiles")).rows).toEqual([{ id }]);
      expect((await db.como("authenticated",id,sid,"select * from public.eventos_scan")).rowCount).toBe(0);
    }
  });
  it("el público solo puede consultar datos agregados/configuración", async () => {
    for (const tabla of ["profiles", "sesiones", "eventos_scan", "app_secrets"]) {
      await expect(db.como("anon",null,null,`select * from public.${tabla}`)).rejects.toMatchObject({ code: "42501" });
    }
    expect((await db.como("anon",null,null,"select cantidad from public.ocupacion_actual")).rows[0].cantidad).toBe(2);
  });
  it("nadie inserta directamente sesiones/eventos ni se convierte en admin", async () => {
    for (const [id,sid] of [[a,sa],[admin,sad]]) {
      await expect(db.como("authenticated",id,sid,"insert into public.sesiones(user_id,zona_id) values ($1,$2)",[b,zona])).rejects.toMatchObject({ code: "42501" });
      await expect(db.como("authenticated",id,sid,"insert into public.eventos_scan(resultado) values ('entrada_ok')")).rejects.toMatchObject({ code: "42501" });
    }
    await expect(db.como("authenticated",a,sa,"update public.profiles set rol='admin' where id=$1",[a])).rejects.toMatchObject({ code: "42501" });
  });
  it("un usuario no cambia configuración y no ejecuta funciones internas", async () => {
    await expect(db.como("authenticated",a,sa,configuracion,[zona,JSON.stringify(horarios)])).rejects.toMatchObject({ code: "42501" });
    await expect(db.como("authenticated",a,sa,"select public.refrescar_ocupacion($1)",[zona])).rejects.toMatchObject({ code: "42501" });
    await expect(db.como("anon",null,null,"select public.registrar_scan('invalido')")).rejects.toMatchObject({ code: "42501" });
  });
  it("admin vigente ve el historial y puede guardar zona y semana juntos", async () => {
    expect((await db.como("authenticated",admin,sad,"select * from public.eventos_scan")).rowCount).toBe(2);
    // La consulta como() revierte al terminar; verificar dentro de la misma transacción.
    const cliente = await db.pool.connect();
    try {
      await cliente.query("begin"); await cliente.query("set local role authenticated");
      await cliente.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify({ sub:admin,session_id:sad,role:"authenticated" })]);
      await cliente.query(configuracion,[zona,JSON.stringify(horarios)]);
      expect((await cliente.query("select aforo_max from public.zonas")).rows[0].aforo_max).toBe(120);
      expect((await cliente.query("select dia_semana from public.horarios_zona")).rows).toEqual([{ dia_semana: 1 }]);
    } finally { await cliente.query("rollback"); cliente.release(); }
  });
  it("revocar sesión o retirar rol cierra acceso incluso con el mismo JWT", async () => {
    await db.pool.query("delete from auth.sessions where id=$1",[sad]);
    expect((await db.como("authenticated",admin,sad,"select public.es_admin() as permitido")).rows[0].permitido).toBe(false);
    expect((await db.como("authenticated",admin,sad,"select * from public.eventos_scan")).rowCount).toBe(0);
    await expect(db.como("authenticated",admin,sad,configuracion,[zona,JSON.stringify(horarios)])).rejects.toMatchObject({ code: "42501" });
    await db.pool.query("insert into auth.sessions(id,user_id) values ($1,$2)",[sad,admin]);
    await db.pool.query("update public.profiles set rol='usuario' where id=$1",[admin]);
    expect((await db.como("authenticated",admin,sad,"select public.es_admin() as permitido")).rows[0].permitido).toBe(false);
  });
  it("rechaza una sesión ajena, ausente o vencida", async () => {
    for (const sid of [sa,null,randomUUID()]) expect((await db.como("authenticated",admin,sid,"select public.sesion_vigente() as v")).rows[0].v).toBe(false);
    await db.pool.query("update auth.sessions set not_after=now()-interval '1 minute' where id=$1",[sad]);
    expect((await db.como("authenticated",admin,sad,"select public.sesion_vigente() as v")).rows[0].v).toBe(false);
  });
  it("configuración inválida no deja un guardado parcial", async () => {
    for (const h of [[...horarios,...horarios],[{ dia_semana:1, apertura:"18:00", cierre:"08:00" }],[]]) {
      await expect(db.como("authenticated",admin,sad,configuracion,[zona,JSON.stringify(h)])).rejects.toMatchObject({ code: "22023" });
      expect((await db.pool.query("select nombre,aforo_max from public.zonas")).rows).toEqual([{ nombre:"Prueba",aforo_max:100 }]);
    }
  });
  it("horario SQL conserva los bordes y cierra días sin fila", async () => {
    await db.pool.query("update public.zonas set timezone='America/Santiago'");
    await db.pool.query("insert into public.horarios_zona values ($1,1,'08:30','18:00')",[zona]);
    for (const [instante,abierta] of [["2026-11-16T11:29:00Z",false],["2026-11-16T11:30:00Z",true],["2026-11-16T21:00:00Z",false],["2026-11-21T12:00:00Z",false]]) {
      expect((await db.pool.query("select public.zona_abierta_en($1,$2) as v",[zona,instante])).rows[0].v).toBe(abierta);
    }
  });
  it("k-anonimato cuenta personas distintas, no visitas repetidas", async () => {
    const ids = Array.from({ length:5 },randomUUID);
    await db.pool.query("insert into auth.users(id) select unnest($1::uuid[])",[ids]);
    async function visita(id) { await db.pool.query("insert into public.sesiones(user_id,zona_id,entrada_at,salida_at,cierre) values ($1,$2,date_trunc('day',now())-interval '12 hours',date_trunc('day',now())-interval '11 hours','usuario')",[id,zona]); }
    for (const id of ids.slice(0,4)) await visita(id);
    await visita(ids[0]);
    const consulta = "select public.personas_distintas($1,now()-interval '1 day',now()) as personas, public.permanencia_promedio($1,now()-interval '1 day',now()) as permanencia";
    expect((await db.como("anon",null,null,consulta,[zona])).rows[0]).toEqual({ personas:null,permanencia:null });
    await visita(ids[4]);
    const resultado = (await db.como("anon",null,null,consulta,[zona])).rows[0];
    expect(Number(resultado.personas)).toBe(5); expect(Number(resultado.permanencia)).toBe(3600);
  });
});

// Registro asistido (migración 13, S-53). A diferencia de como(), confirma la transacción.
async function confirmado(uid, sid, sql, parametros = []) {
  const cliente = await db.pool.connect();
  try {
    await cliente.query("begin"); await cliente.query("set local role authenticated");
    await cliente.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify({ role:"authenticated", sub:uid, session_id:sid })]);
    const resultado = await cliente.query(sql, parametros);
    await cliente.query("commit");
    return resultado.rows[0];
  } catch (error) { await cliente.query("rollback"); throw error; }
  finally { cliente.release(); }
}
const entradaAsistida = "select * from public.registrar_entrada_asistida($1,$2)";
const salidaAsistida = "select * from public.registrar_salida_asistida($1)";
async function contador() { return (await db.pool.query("select cantidad from public.ocupacion_actual where zona_id=$1",[zona])).rows[0].cantidad; }

describe("registro asistido: acceso y reglas en PostgreSQL", () => {
  beforeEach(async () => { await db.pool.query("update public.zonas set hora_apertura='00:00', hora_cierre='24:00'"); });

  it("solo un administrador con sesión vigente puede registrar", async () => {
    await expect(db.como("anon",null,null,entradaAsistida,[zona,randomUUID()])).rejects.toMatchObject({ code:"42501" });
    await expect(db.como("anon",null,null,salidaAsistida,[randomUUID()])).rejects.toMatchObject({ code:"42501" });
    for (const [uid,sid] of [[a,sa],[admin,null],[admin,sa],[admin,randomUUID()]]) {
      await expect(db.como("authenticated",uid,sid,entradaAsistida,[zona,randomUUID()])).rejects.toMatchObject({ code:"42501" });
      await expect(db.como("authenticated",uid,sid,salidaAsistida,[randomUUID()])).rejects.toMatchObject({ code:"42501" });
    }
    await db.pool.query("delete from auth.sessions where id=$1",[sad]);
    await expect(db.como("authenticated",admin,sad,entradaAsistida,[zona,randomUUID()])).rejects.toMatchObject({ code:"42501" });
    // Ni siquiera el administrador escribe directamente: no hay grants de tabla nuevos.
    await db.pool.query("insert into auth.sessions(id,user_id) values ($1,$2)",[sad,admin]);
    await expect(db.como("authenticated",admin,sad,"insert into public.sesiones(zona_id,origen,registrada_por,solicitud_id) values ($1,'asistida',$2,$3)",[zona,admin,randomUUID()])).rejects.toMatchObject({ code:"42501" });
    expect(await contador()).toBe(2);
  });

  it("entrada y salida anónimas auditan al administrador y mueven el mismo contador", async () => {
    const entrada = await confirmado(admin,sad,entradaAsistida,[zona,randomUUID()]);
    expect(entrada.resultado).toBe("entrada_ok"); expect(await contador()).toBe(3);
    const fila = (await db.pool.query("select user_id,origen,registrada_por,cerrada_por,salida_at from public.sesiones where id=$1",[entrada.visita_id])).rows[0];
    expect(fila).toEqual({ user_id:null, origen:"asistida", registrada_por:admin, cerrada_por:null, salida_at:null });
    // Un usuario común solo ve sus propias sesiones, nunca la visita asistida.
    expect((await db.como("authenticated",a,sa,"select user_id from public.sesiones")).rows).toEqual([{ user_id:a }]);
    expect((await db.como("authenticated",admin,sad,"select id from public.sesiones where origen='asistida' and salida_at is null")).rows).toEqual([{ id:entrada.visita_id }]);
    const salida = await confirmado(admin,sad,salidaAsistida,[entrada.visita_id]);
    expect(salida.resultado).toBe("salida_ok"); expect(await contador()).toBe(2);
    expect((await db.pool.query("select cierre,cerrada_por from public.sesiones where id=$1",[entrada.visita_id])).rows[0]).toEqual({ cierre:"usuario", cerrada_por:admin });
    expect((await confirmado(admin,sad,salidaAsistida,[entrada.visita_id])).resultado).toBe("sin_visita_abierta");
    const qr = (await db.pool.query("select id from public.sesiones where user_id=$1",[a])).rows[0].id;
    expect((await confirmado(admin,sad,salidaAsistida,[qr])).resultado).toBe("sin_visita_abierta");
    expect(await contador()).toBe(2);
  });

  it("la misma solicitud no duplica la visita", async () => {
    const solicitud = randomUUID();
    const uno = await confirmado(admin,sad,entradaAsistida,[zona,solicitud]);
    const dos = await confirmado(admin,sad,entradaAsistida,[zona,solicitud]);
    expect(dos).toEqual(uno); expect(await contador()).toBe(3);
    const otra = randomUUID();
    await db.pool.query("insert into public.zonas(id,slug,nombre,aforo_max,timezone,hora_apertura,hora_cierre) values ($1,'otra','Otra',10,'UTC','00:00','24:00')",[otra]);
    await expect(confirmado(admin,sad,entradaAsistida,[otra,solicitud])).rejects.toMatchObject({ code:"22023" });
    await expect(confirmado(admin,sad,entradaAsistida,[zona,null])).rejects.toMatchObject({ code:"22023" });
  });

  it("aplica el horario semanal y el estado de la zona igual que el QR", async () => {
    const abierta = await confirmado(admin,sad,entradaAsistida,[zona,randomUUID()]);
    const hoy = Number((await db.pool.query("select extract(isodow from now() at time zone 'UTC')::int as d")).rows[0].d);
    // Solo otro día con horario: hoy queda cerrado.
    await db.pool.query("insert into public.horarios_zona values ($1,$2,'00:00','24:00')",[zona,hoy % 7 + 1]);
    expect((await confirmado(admin,sad,entradaAsistida,[zona,randomUUID()])).resultado).toBe("fuera_horario");
    expect((await confirmado(admin,sad,salidaAsistida,[abierta.visita_id])).resultado).toBe("fuera_horario");
    await db.pool.query("delete from public.horarios_zona");
    await db.pool.query("update public.zonas set activa=false");
    expect((await confirmado(admin,sad,entradaAsistida,[zona,randomUUID()])).resultado).toBe("zona_inactiva");
    expect((await confirmado(admin,sad,salidaAsistida,[abierta.visita_id])).resultado).toBe("zona_inactiva");
    expect((await confirmado(admin,sad,entradaAsistida,[randomUUID(),randomUUID()])).resultado).toBe("zona_inexistente");
    expect(await contador()).toBe(3);
  });

  it("el esquema rechaza filas incoherentes y conserva la auditoría", async () => {
    const insertar = "insert into public.sesiones(user_id,zona_id,origen,registrada_por,solicitud_id,salida_at,cierre,cerrada_por) values ($1,$2,$3,$4,$5,$6,$7,$8)";
    for (const valores of [
      [a,zona,"asistida",admin,randomUUID(),null,null,null],
      [null,zona,"qr",null,null,null,null,null],
      [a,zona,"qr",admin,null,null,null,null],
      [null,zona,"asistida",null,randomUUID(),null,null,null],
      [null,zona,"asistida",admin,randomUUID(),null,null,admin],
      [null,zona,"asistida",admin,randomUUID(),new Date(),"auto",admin],
      [null,zona,"otro",admin,randomUUID(),null,null,null],
    ]) await expect(db.pool.query(insertar,valores)).rejects.toMatchObject({ code:"23514" });
    await confirmado(admin,sad,entradaAsistida,[zona,randomUUID()]);
    await expect(db.pool.query("delete from auth.users where id=$1",[admin])).rejects.toMatchObject({ code:"23503" });
  });

  it("cierre automático, resumen diario y k-anonimato tratan las visitas asistidas", async () => {
    await db.pool.query("delete from public.sesiones");
    const ayer = "date_trunc('day',now())-interval '12 hours'";
    async function asistida(minutos, cierre = "usuario") {
      await db.pool.query(`insert into public.sesiones(user_id,zona_id,origen,registrada_por,solicitud_id,entrada_at,salida_at,cierre,cerrada_por)
        values (null,$1,'asistida',$2,$3,${ayer},${ayer}+make_interval(mins=>$4),$5::public.tipo_cierre,case when $5='usuario' then $2::uuid end)`,[zona,admin,randomUUID(),minutos,cierre]);
    }
    for (let i=0;i<10;i++) await asistida(120);
    const consulta = "select public.personas_distintas($1,now()-interval '1 day',now()) as personas, public.permanencia_promedio($1,now()-interval '1 day',now()) as permanencia";
    // 10 visitas anónimas no son 10 personas: no desbloquean el k = 5.
    expect((await db.como("anon",null,null,consulta,[zona])).rows[0]).toEqual({ personas:null, permanencia:null });
    const ids = Array.from({ length:5 },randomUUID);
    await db.pool.query("insert into auth.users(id) select unnest($1::uuid[])",[ids]);
    for (const id of ids) await db.pool.query(`insert into public.sesiones(user_id,zona_id,entrada_at,salida_at,cierre) values ($1,$2,${ayer},${ayer}+interval '1 hour','usuario')`,[id,zona]);
    await asistida(600,"auto"); // cierre automático: fuera de la permanencia
    const r = (await db.como("anon",null,null,consulta,[zona])).rows[0];
    // Personas = solo identificadas; permanencia = (5×60 + 10×120) / 15 minutos.
    expect(Number(r.personas)).toBe(5); expect(Number(r.permanencia)).toBe(6000);
    await db.pool.query("select public.cron_resumen_diario()");
    const resumen = (await db.pool.query("select entradas,salidas,sesiones_cerradas,permanencia_prom_seg from public.resumen_diario where zona_id=$1",[zona])).rows[0];
    expect(resumen).toEqual({ entradas:16, salidas:16, sesiones_cerradas:16, permanencia_prom_seg:6000 });
    // Una visita asistida olvidada se cierra sola, sin autor y con tope de 8 h.
    await db.pool.query("delete from public.sesiones");
    await db.pool.query("insert into public.sesiones(user_id,zona_id,origen,registrada_por,solicitud_id,entrada_at) values (null,$1,'asistida',$2,$3,now()-interval '9 hours')",[zona,admin,randomUUID()]);
    expect(await contador()).toBe(1);
    await db.pool.query("select public.cron_cierre_auto()");
    expect((await db.pool.query("select cierre,cerrada_por,salida_at-entrada_at as duracion from public.sesiones")).rows[0]).toMatchObject({ cierre:"auto", cerrada_por:null, duracion:{ hours:8 } });
    expect(await contador()).toBe(0);
  });
});
