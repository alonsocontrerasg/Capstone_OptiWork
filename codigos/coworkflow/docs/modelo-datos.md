# CoworkFlow — Modelo de datos (Etapa 2)

Esquema SQL implementado en `supabase/migrations/`. Complementa `docs/arquitectura.md`;
la justificación de cada decisión de seguridad está en `docs/decisiones-seguridad.md`.

## Cómo aplicar

No hay Supabase CLI en este proyecto: las migraciones se pegan en el **SQL Editor** de
Supabase, **en orden de nombre de archivo**, y al final se ejecuta `verificacion.sql`.

| # | Archivo | Contenido |
|---|---------|-----------|
| 1 | `20261106000000_enums_y_tablas.sql` | extensiones, enums, tablas, checks, índices y `enable row level security` |
| 2 | `20261106000001_triggers_perfil.sql` | alta de perfil (`auth.users` → `profiles`) y protección de `rol` |
| 3 | `20261106000002_triggers_ocupacion.sql` | contador `ocupacion_actual` + publicación Realtime |
| 4 | `20261106000003_rls_policies.sql` | políticas RLS y privilegios de tabla |
| 5 | `20261106000004_rpc_registrar_scan.sql` | RPC de check-in/check-out con HMAC |
| 6 | `20261106000005_stats.sql` | estadísticas públicas con k-anonimato por personas distintas |
| 7 | `20261106000006_pg_cron_jobs.sql` | snapshots, cierre automático, resumen diario y retención |
| 8 | `20261110000000_consentimiento_y_scan.sql` | Etapa 3: `sin_consentimiento`, RPC `registrar_consentimiento` y `registrar_scan` con gate de consentimiento |
| 9 | `20261111000000_dashboard_agregados.sql` | Etapa 5: agregados del dashboard (`ocupacion_por_franja` y `ocupacion_hoy`) sobre `snapshots_ocupacion`, sin PII |
| 10 | `20261118000000_horario_semanal.sql` | Etapa 6b: horario semanal (`horarios_zona`), `zona_abierta_en` y `ocupacion_por_franja` resuelta por el día de cada snapshot |
| 11 | `20261119000000_ocupacion_concurrente.sql` | contador serializado por zona y triggers por sentencia (S-47) |
| 12 | `20261120000000_administracion.sql` | `sesion_vigente()`, `es_admin()` con sesión revocable y `actualizar_configuracion_zona` (S-49, S-50) |
| 13 | `20261207000000_registro_asistido.sql` | registro asistido de visitas anónimas: columnas de origen/auditoría en `sesiones` y RPC `registrar_entrada_asistida`/`registrar_salida_asistida` (S-53) |

> ⚠️ La migración 8 empieza con un `alter type ... add value` **aislado**: hay que seleccionarlo y
> ejecutarlo solo, y después el resto del archivo. Postgres no permite usar un valor nuevo de un enum
> dentro de la misma transacción en la que se agrega.

Luego, en el SQL Editor:
1. `supabase/seed.sql` → crea la zona `hub-providencia` (aforo 100, umbrales 40/80) y, después de
   la migración 10, su horario semanal (lun–jue 08:30–18:00, vie 08:30–17:00).
2. `supabase/verificacion.sql` → confirma RLS, políticas, privilegios, funciones, Realtime y cron.

## Extensiones

- **pgcrypto**: `hmac()`/`digest()`. En Supabase vive en el esquema **`extensions`** (no en
  `public`). Por eso la RPC llama a **`extensions.hmac(...)`**. La migración 1 detecta el
  esquema real y emite un `NOTICE` si no está en `extensions`. No agregamos `extensions` al
  `search_path` de las funciones: se cualifica el nombre, que es más restrictivo.
- **pg_cron**: se habilita desde **Dashboard → Database → Extensions** (no basta con
  `create extension` desde el SQL Editor). Ver "Pasos manuales".

## Enums

| Enum | Valores |
|------|---------|
| `public.rol_usuario` | `usuario`, `admin` |
| `public.tipo_cierre` | `usuario`, `auto` |
| `public.tipo_scan` | `entrada`, `salida` |
| `public.resultado_scan` | `entrada_ok`, `salida_ok`, `sesion_ya_abierta`, `sin_sesion_abierta`, `cooldown`, `demasiados_intentos`, `token_expirado`, `token_invalido`, `no_autenticado`, `fuera_horario`, `zona_inactiva`, `rate_limited`, `sin_consentimiento` |

## Tablas

### `profiles` (1:1 con `auth.users`)
| Columna | Tipo | Notas |
|---------|------|-------|
| `id` | `uuid` PK | `references auth.users(id) on delete cascade` |
| `rol` | `rol_usuario` | `not null default 'usuario'`; protegido por trigger |
| `consentimiento_at` | `timestamptz` | `NULL` = no aceptó. Lo escribe la RPC `registrar_consentimiento` (Etapa 3) |
| `consentimiento_version` | `integer` | versión del aviso aceptado |
| `creado_at` | `timestamptz` | `default now()` |

### `zonas`
| Columna | Tipo | Notas |
|---------|------|-------|
| `id` | `uuid` PK | `default gen_random_uuid()` |
| `slug` | `text` | `unique`, `check` kebab-case |
| `nombre` | `text` | |
| `aforo_max` | `integer` | `check > 0` |
| `umbral_bajo` | `integer` | `default 40`, `check 0..100` |
| `umbral_alto` | `integer` | `default 80`, `check 0..100` |
| `hora_apertura` | `time` | `default '08:00'` |
| `hora_cierre` | `time` | `default '20:00'` |
| `timezone` | `text` | `default 'America/Santiago'`, validado por trigger |
| `activa` | `boolean` | `default true` |

Checks: `zonas_umbrales_orden (umbral_bajo < umbral_alto)` y
`zonas_horario_orden (hora_apertura < hora_cierre)` (el horario no cruza medianoche).

### `horarios_zona` (migración 10, Etapa 6b)
| Columna | Tipo | Notas |
|---------|------|-------|
| `zona_id` | `uuid` | `references zonas(id) on delete cascade`; parte de la PK |
| `dia_semana` | `smallint` | `check 1..7`, ISO 8601: 1 = lunes … 7 = domingo (igual que `extract(isodow)`) |
| `apertura` | `time` | |
| `cierre` | `time` | |

PK `(zona_id, dia_semana)`; check `horarios_zona_orden (apertura < cierre)`. RLS con lectura
pública (`anon`, `authenticated`) y escritura solo admin (`es_admin()`), con los mismos privilegios
de tabla que `zonas`. **Regla de compatibilidad:** un día **sin fila** está cerrado; una zona **sin
ninguna fila** sigue usando `zonas.hora_apertura`/`hora_cierre`, así que las zonas anteriores a la
migración 10 no necesitan cambios. `zona_abierta_en(uuid, timestamptz)` resuelve el día local y
`zona_abierta(uuid)` es su wrapper con `now()`; `ocupacion_por_franja` compara cada snapshot con el
horario de su día (detalle en S-45).

### `sesiones`
| Columna | Tipo | Notas |
|---------|------|-------|
| `id` | `uuid` PK | `default gen_random_uuid()` |
| `user_id` | `uuid` | `references auth.users(id) on delete cascade`; `NULL` solo en visitas asistidas (migración 13) |
| `zona_id` | `uuid` | `references zonas(id) on delete restrict` |
| `entrada_at` | `timestamptz` | `default now()` |
| `salida_at` | `timestamptz` | `NULL` = sesión abierta |
| `cierre` | `tipo_cierre` | `NULL` si abierta; `usuario` (cierre manual: QR o administrador) / `auto` (cron) al cerrar |
| `origen` | `text` | `not null default 'qr'`; `'qr'` o `'asistida'` (migración 13) |
| `registrada_por` | `uuid` | administrador que marcó la entrada asistida; `references auth.users(id) on delete restrict` |
| `cerrada_por` | `uuid` | administrador que marcó la salida asistida; `NULL` si la cerró el cron; `on delete restrict` |
| `solicitud_id` | `uuid` | clave de idempotencia de la entrada asistida (una por clic) |

Índices: `sesiones_una_abierta_por_usuario` (UNIQUE parcial `where salida_at is null`,
garantiza una sola sesión abierta por usuario; varias visitas asistidas con `user_id NULL` pueden
estar abiertas a la vez), `sesiones_zona_abiertas`, `sesiones_zona_entrada`,
`sesiones_asistida_solicitud` (UNIQUE parcial `(registrada_por, solicitud_id) where origen = 'asistida'`)
y `sesiones_asistidas_abiertas` (`(zona_id, entrada_at) where origen = 'asistida' and salida_at is null`).

Check `sesiones_origen_coherente`: una sesión `qr` siempre tiene `user_id` y nunca columnas de
auditoría ni `solicitud_id`; una `asistida` nunca tiene `user_id`, siempre tiene `registrada_por` y
`solicitud_id`, y `cerrada_por` solo existe con `salida_at` y `cierre = 'usuario'`.

### `eventos_scan` (auditoría)
| Columna | Tipo | Notas |
|---------|------|-------|
| `id` | `uuid` PK | |
| `user_id` | `uuid` | `NULL` en intentos sin identidad; `on delete set null` |
| `zona_id` | `uuid` | `NULL` si el token ilegible no permitió extraerla |
| `tipo` | `tipo_scan` | `NULL` si el token ilegible |
| `ts` | `timestamptz` | `default now()` |
| `resultado` | `resultado_scan` | `not null` |

### `ocupacion_actual` (agregado; única tabla en Realtime)
`zona_id` PK `references zonas(id) on delete cascade`, `cantidad integer not null default 0`
(`check >= 0`), `updated_at timestamptz`. Se recalcula en la misma transacción que cada
cambio de `sesiones`.

### `snapshots_ocupacion`
PK `(zona_id, ts)`; `cantidad integer` (`check >= 0`). Una fila cada 5 min por zona.

### `resumen_diario`
PK `(zona_id, fecha)`; `entradas`, `salidas`, `sesiones_cerradas`, `pico` (`integer`) y
`permanencia_prom_seg` (`double precision`, **nullable**). Sobrevive a la purga de 90 días.

`permanencia_prom_seg` se calcula **solo** con sesiones cerradas por el usuario (`cierre = 'usuario'`):
los cierres `auto` son topes administrativos (8 h o fin de horario) y no miden una permanencia real.
Además queda en `NULL` cuando esas sesiones provienen de menos de 5 **personas distintas**
(`count(distinct user_id) < 5`, **k-anonimato**, mismo umbral `k = 5` que `stats.sql`): la tabla la
puede leer `anon`, y un promedio calculado sobre 1–4 personas describiría la jornada de alguien
concreto. El conteo es por persona y no por sesión: varias sesiones del mismo día son la misma
persona. Por eso no se usa `0` como valor por defecto: `NULL` significa «no publicable» y el dashboard
debe mostrarlo como «sin datos».

### Estadísticas públicas (`stats.sql`)

`permanencia_promedio()` y `personas_distintas()` reciben `(zona_id, p_desde, p_hasta)` y:

- alinean ambos extremos a medianoche de la zona:
  `date_trunc('day', x at time zone z.timezone) at time zone z.timezone` (`z.timezone` se lee de
  `zonas`; si la zona no existe, devuelven `NULL`);
- responden **solo** a rangos de 1..90 días completos (la ventana de retención de crudos); fuera de
  eso devuelven `NULL`. El rango es semiabierto `[día(p_desde), día(p_hasta))`: para un solo día hay
  que pasar el límite del día siguiente, y si ambos extremos caen el mismo día calendario el rango
  queda vacío (`NULL`, no una celda de 0 minutos);
- exigen `count(distinct user_id) >= 5` sobre el conjunto que agregan (**personas distintas**, no
  sesiones), y `permanencia_promedio()` promedia solo sesiones con `cierre = 'usuario'`.

`NULL` significa «sin datos publicables» (nunca `0`). Límite aceptado y documentado: el k-anonimato no
impide comparar dos rangos solapados y despejar la celda restante (ataque por diferencia); ver
`docs/decisiones-seguridad.md` (S-23).

### Agregados del dashboard (`dashboard_agregados.sql`, migración 9)

El dashboard público **no** lee `snapshots_ocupacion` crudo: PostgREST corta cada respuesta en
1000 filas y 30 días de snapshots cada 5 min son ~8.640, así que la consulta se truncaría en
silencio. La migración 9 agrega en Postgres y devuelve como máximo 168 filas (7 días de la
semana × 24 horas; 30 días solo acumula más muestras por celda) o 300 (un día de 25 h por DST;
288 en uno de 24 h):

- `ocupacion_por_franja(p_zona_id uuid, p_dias integer)` devuelve
  `(dow integer, hora integer, promedio double precision, muestras bigint)`.
  - `p_dias` solo acepta **7 o 30**; cualquier otro valor (incluido `NULL`) devuelve el conjunto
    vacío, no un error. Es una lista cerrada: el cliente no puede pedir rangos arbitrarios.
  - La ventana son **días civiles completos de la zona**: `p_dias` días que terminan en la
    medianoche local de hoy, rango semiabierto `[desde, hasta)`. Se calcula sobre el reloj local
    (`now() at time zone z.timezone`) y luego se vuelve a `timestamptz`, así que atraviesa los
    cambios de horario de verano sin correrse un día.
  - `dow` es ISO 8601 (`1` = lunes … `7` = domingo) y `hora` es `0..23`, ambos en la zona horaria
    de la zona.
  - Solo se agregan snapshots cuya hora local cae en `[hora_apertura, hora_cierre)`; el mapa de
    calor nunca muestra horas en que el cowork está cerrado. `promedio` es el promedio de las
    muestras existentes de esa celda y `muestras` cuántas hay: una celda sin muestras **no
    aparece** y el dashboard la pinta como «sin dato», nunca como `0`.
  - El resultado va ordenado por `dow, hora` y usa el índice `(zona_id, ts)` de la PK.

- `ocupacion_hoy(p_zona_id uuid)` devuelve `(ts timestamptz, cantidad integer)`: los snapshots del
  día local actual, `[medianoche local, siguiente medianoche local)`, ordenados por `ts` y con
  `limit 300` (25 h × 12 bins de 5 min). Alimenta la curva de «hoy», para que el dashboard no
  quede vacío durante el primer día. El tope cubre el día de 25 h por DST (300 snapshots) y deja
  margen sobre un día normal (288); `verificacion.sql` comprueba que no se superen las 300.

Ambas son `SECURITY DEFINER` con `search_path = public, pg_temp`, `STABLE`, y solo leen
`snapshots_ocupacion` (agregados; no hay `user_id` ni sesiones). `EXECUTE` se revoca a `public`
y se concede únicamente a `anon` y `authenticated`; `verificacion.sql` comprueba además que no
quede el grant implícito a `PUBLIC` y que `p_dias = 5` devuelva 0 filas.

`resumen_diario` **no** se usa en el dashboard: sus `entradas`/`salidas`/`pico` no pasan por
k-anonimato. Las únicas estadísticas de sesiones que se muestran son `permanencia_promedio` y
`personas_distintas`, que exigen `count(distinct user_id) >= 5`.

### `app_secrets`
`clave` PK `text`, `valor` `text not null`, `actualizado_at`. RLS activa, **sin políticas**.
Solo se lee mediante funciones `SECURITY DEFINER`.

| `clave` | `valor` | Uso |
|---------|---------|-----|
| `qr_token_secret` | hex de 64 caracteres (256 bits de entropía) | clave HMAC del token QR; la clave usada es el **texto** del secreto (64 bytes UTF-8), no los 32 bytes que representa el hex (`verificacion.sql` exige ≥ 64 caracteres) |
| `qr_window_seconds` | `45` | duración de la ventana rotativa, en segundos |

`qr_window_seconds` **debe ser igual a `QR_WINDOW_SECONDS` del `.env` (45)**; ver «Formato del
token QR». Si la fila no existe, la RPC usa `c_ventana_default = 45`
(`..._rpc_registrar_scan.sql`), que es el valor de `.env.example`, así que por defecto ambos
lados ya coinciden.

## Triggers

| Trigger | Tabla | Función | Efecto |
|---------|-------|---------|--------|
| `on_auth_user_created` | `auth.users` (AFTER INSERT) | `handle_new_user()` | crea la fila en `profiles` con rol `usuario` |
| `trg_proteger_rol` | `profiles` (BEFORE UPDATE) | `proteger_rol()` | bloquea cambiar `rol` si el JWT es `authenticated`/`anon` |
| `trg_validar_timezone_zona` | `zonas` (BEFORE INSERT/UPDATE) | `validar_timezone_zona()` | rechaza `timezone` que no exista en `pg_timezone_names` |
| `trg_zonas_crear_ocupacion` | `zonas` (AFTER INSERT) | `crear_ocupacion_inicial()` | crea la fila de `ocupacion_actual` |
| `trg_sesiones_actualizar_ocupacion` | `sesiones` (AFTER INSERT, STATEMENT) | `actualizar_ocupacion()` | recalcula una vez por zona del lote, con bloqueo previo al COUNT |
| `trg_sesiones_actualizar_ocupacion_update` | `sesiones` (AFTER UPDATE, STATEMENT) | `actualizar_ocupacion()` | recalcula zonas anteriores y nuevas en orden UUID |
| `trg_sesiones_actualizar_ocupacion_delete` | `sesiones` (AFTER DELETE, STATEMENT) | `actualizar_ocupacion()` | recalcula las zonas de las sesiones eliminadas |

La migración `20261119000000_ocupacion_concurrente.sql` reemplaza el trigger por fila.
`refrescar_ocupacion` bloquea la fila de `ocupacion_actual` con `FOR UPDATE` antes de contar,
y hace el `COUNT` en otra sentencia `VOLATILE`: en READ COMMITTED ve los commits ocurridos
durante la espera. El bloqueo dura hasta terminar la transacción. Trigger y `cron_snapshot`
recorren las zonas por UUID ascendente; no existe un bloqueo global entre zonas (S-47).

## Funciones y privilegios EXECUTE

Todas son `SECURITY DEFINER` con `search_path` fijo. Se revoca `EXECUTE` a
`public`, `anon` y `authenticated` salvo lo indicado.

| Función | `anon` | `authenticated` | Uso |
|---------|:------:|:---------------:|-----|
| `registrar_scan(text)` | ✗ | ✓ | RPC de check-in/check-out (exige consentimiento) |
| `registrar_consentimiento(integer)` | ✗ | ✓ | registra la aceptación del aviso (Ley 21.719) |
| `registrar_entrada_asistida(uuid, uuid)` | ✗ | ✓ | entrada anónima asistida; dentro exige `es_admin()` (S-53) |
| `registrar_salida_asistida(uuid)` | ✗ | ✓ | salida de una visita asistida abierta; dentro exige `es_admin()` (S-53) |
| `es_admin()` | ✗ | ✓ | helper RLS |
| `permanencia_promedio(...)` | ✓ | ✓ | estadística pública (solo `cierre = 'usuario'`) |
| `personas_distintas(...)` | ✓ | ✓ | estadística pública (`count(distinct user_id)`) |
| `ocupacion_por_franja(uuid, integer)` | ✓ | ✓ | agregado público día ISO × hora (solo snapshots, 7 o 30 días) |
| `ocupacion_hoy(uuid)` | ✓ | ✓ | snapshots del día local actual (máx. 300, solo agregados) |
| `handle_new_user`, `proteger_rol`, `validar_timezone_zona`, `refrescar_ocupacion`, `crear_ocupacion_inicial`, `actualizar_ocupacion`, `obtener_secreto_qr`, `zona_abierta_en`, `zona_abierta`, `cron_*` | ✗ | ✗ | solo trigger/cron/RPC interno |

`service_role` ya tiene `EXECUTE` en `refrescar_ocupacion(uuid)` por los privilegios por defecto
de Supabase (verificado con `has_function_privilege` el 2026-11-11); la migración 9 no lo
modifica. La simulación local lo usa para reconciliar `ocupacion_actual` después de insertar
sesiones. No es invocable con `anon` ni `authenticated`.

## Jobs de pg_cron

| Job | Cron (UTC) | Función | Qué hace |
|-----|-----------|---------|----------|
| `coworkflow_snapshot` | `*/5 * * * *` | `cron_snapshot()` | recalcula y guarda snapshot alineado a 5 min |
| `coworkflow_cierre_auto` | `*/15 * * * *` | `cron_cierre_auto()` | cierra sesiones > 8 h o fuera de horario (`cierre='auto'`, `salida_at = least(now(), entrada_at + 8 h)`) |
| `coworkflow_resumen_diario` | `10 5 * * *` | `cron_resumen_diario()` | consolida el día anterior (hora local de cada zona) |
| `coworkflow_retencion` | `0 6 * * *` | `cron_retencion()` | purga crudos > 90 días (conserva agregados) |

Los horarios son en UTC; `10 5 * * *` cae después de medianoche en Chile (UTC-3/-4),
así el resumen del día anterior ya está completo.

## Reglas de `registrar_scan`

Orden de verificación dentro de la RPC (todo en una transacción):

1. `auth.uid()` presente → si no, `no_autenticado` (no escribe nada).
2. **Consentimiento**: si `profiles.consentimiento_at` es `NULL` → `sin_consentimiento` (no escribe
   nada, ni siquiera en `eventos_scan`). Es un gate previo, no un resultado de intento.
3. Límite de 10 intentos inválidos por minuto → `demasiados_intentos`. Cuenta las filas de
   `eventos_scan` del usuario con `ts > now() - interval '1 minute'` y `resultado not in
   ('entrada_ok', 'salida_ok')`; cuando ya hay 10, el intento siguiente se rechaza **sin insertar fila**
   (si no, el contador nunca bajaría).
4. Firma HMAC y formato del token → `token_invalido`.
5. Ventana actual o anterior → `token_expirado`.
6. Zona activa / horario → `zona_inactiva`, `fuera_horario`.
7. Cooldown de 30 s → `cooldown`.
8. Reglas de sesión → `sesion_ya_abierta`, `sin_sesion_abierta`, o `entrada_ok` / `salida_ok`.

`rate_limited` **no** lo emite la RPC: es un resultado sintético del borde. `POST /api/scan` responde
`rate_limited` (429) cuando Upstash niega el intento —60/min por IP o 10/min por usuario— sin llegar a
llamar a `registrar_scan` (ver `docs/decisiones-seguridad.md`, S-30). La RPC solo puede devolver valores
de `public.resultado_scan`, y `demasiados_intentos` sí viene de ella (paso 3).

La versión 2 de la RPC (`20261110000000_consentimiento_y_scan.sql`) es una copia exacta de la
migración 5 con **una sola** adición: el paso 2. Se mantuvo todo lo demás igual (incluido el orden y
los comentarios) para que el diff sea auditable.

## Registro asistido (migración 13, S-53)

Para personas que no pueden escanear el QR (por ejemplo, personas ciegas o sin celular), un
administrador marca la entrada y la salida desde `/admin`. La visita es **anónima**: es una fila de
`sesiones` con `origen = 'asistida'` y `user_id NULL`; solo guarda zona, horas, `registrada_por`,
`cerrada_por` y `solicitud_id`. No se escribe en `eventos_scan` (su enum no tiene estos resultados):
la auditoría vive en las columnas de `sesiones` y, como el resto de los crudos, se purga a los 90 días.

Ambas RPC son `SECURITY DEFINER` con `search_path` fijo, `EXECUTE` solo para `authenticated` y, como
primera sentencia, `es_admin()` (rol `admin` + sesión de Auth vigente); si falla → `42501`. Argumentos
nulos → `22023`. Devuelven una fila con un resultado de una lista cerrada:

| RPC | Orden de verificación | Resultados |
|-----|----------------------|------------|
| `registrar_entrada_asistida(p_zona_id, p_solicitud)` → `(resultado, visita_id, hora)` | 1. misma `solicitud_id` del mismo admin ya registrada → devuelve esa visita (idempotente; otra zona → `22023`); 2. zona existente, `activa` y `zona_abierta` (mismas reglas que el paso 7 de `registrar_scan`); 3. `insert ... on conflict do nothing` | `entrada_ok`, `zona_inexistente`, `zona_inactiva`, `fuera_horario` |
| `registrar_salida_asistida(p_visita_id)` → `(resultado, hora)` | 1. `select ... for update` de la visita asistida abierta; 2. zona `activa` y `zona_abierta` (igual que la salida por QR); 3. `salida_at = now()`, `cierre = 'usuario'`, `cerrada_por = auth.uid()` | `salida_ok`, `sin_visita_abierta`, `zona_inactiva`, `fuera_horario` |

No hay cooldown de 30 s (no hay persona identificada a quien aplicarlo): lo reemplazan la clave de
idempotencia, el botón deshabilitado mientras se envía y los límites de `POST /api/admin/asistido`
(60/min por IP y 30/min por administrador).

**Efecto en el resto del sistema (sin redefinir ninguna función):**

- **Ocupación, snapshots y Realtime:** la visita abierta suma y la cerrada resta. El trigger por
  sentencia de la migración 11 recalcula `ocupacion_actual` con el mismo bloqueo por zona (S-47).
- **Cierre automático:** `cron_cierre_auto` cierra visitas asistidas olvidadas (> 8 h o fuera de
  horario) con `cierre = 'auto'` y `cerrada_por NULL`.
- **`resumen_diario`:** `entradas`, `salidas` y `sesiones_cerradas` incluyen las visitas asistidas.
- **Personas distintas:** `count(distinct user_id)` ignora `NULL`, así que las visitas asistidas
  **no cuentan como personas** ni ayudan a alcanzar `k = 5`. La cifra pasa a ser «personas
  identificadas distintas» (una cota inferior): no se puede saber si dos visitas anónimas son la
  misma persona, y así el k-anonimato nunca se debilita.
- **Permanencia promedio:** las visitas cerradas por un administrador (`cierre = 'usuario'`)
  **entran en el promedio**, porque su duración es real; las cerradas por el cron no. El umbral `k`
  sigue contando solo personas identificadas, así que el promedio solo se publica con ≥ 5 personas
  con QR en el conjunto (el de `resumen_diario.permanencia_prom_seg` sigue la misma regla).

## Formato del token QR (contrato con Etapa 3)

```
v1.<zona_uuid>.<entrada|salida>.<ventana>.<hmac_hex>
```

- `v1` = versión del formato.
- `zona_uuid` = `zonas.id` en formato UUID.
- `entrada|salida` = modo.
- `ventana` = `floor(epoch / QR_WINDOW_SECONDS)` (por defecto 45 s).
- `hmac_hex` = `HMAC-SHA256(payload, secreto)` en hex minúscula (64 caracteres), donde
  `payload = "v1.<zona_uuid>.<modo>.<ventana>"`. La **clave** es el **texto** del secreto
  (`qr_token_secret` / `QR_TOKEN_SECRET`) tal cual: 64 caracteres ASCII = 64 bytes UTF-8, igual que
  `extensions.hmac(text, text, 'sha256')` en Postgres. **No** son los 32 bytes que representa el hex;
  por eso el servidor firma con `new TextEncoder().encode(secretoHex)`. Vector de prueba (para el test
  de Vitest): `HMAC-SHA256("v1.00000000-0000-4000-8000-000000000000.entrada.123", clave = "ab" × 32)` =
  `fd5034f93e12180c2b8169e2cac20f53a0de3848fb6b046186bfc1138fa5bdef`.

El servidor acepta la **ventana actual y la anterior** (hasta ~90 s de margen).

### Coincidencia obligatoria de la ventana: 45 s

`qr_window_seconds` (`app_secrets`) y `QR_WINDOW_SECONDS` (`.env.local` / Vercel) **deben tener
el mismo valor: `45`**. El servidor firma la ventana calculada con `QR_WINDOW_SECONDS` y la RPC
la valida con `qr_window_seconds`; si los valores difieren, la ventana firmada nunca cae en
«actual o anterior» y **todos** los escaneos se rechazan con `token_expirado` (falla cerrado:
no abre un hueco de seguridad, pero rompe el check-in). Si cambias uno, cambia el otro y
re-despliega; el QR vigente se invalida solo.

| Dónde | Nombre | Valor |
|-------|--------|-------|
| `.env.local` / Vercel | `QR_WINDOW_SECONDS` | `45` |
| `app_secrets` (SQL) | fila con `clave = 'qr_window_seconds'` | `45` |
| RPC, si falta la fila | `c_ventana_default` en `..._rpc_registrar_scan.sql` | `45` |

## Pasos manuales (una sola vez)

### 1. Habilitar pg_cron
Dashboard → **Database → Extensions** → habilitar **pg_cron**. Luego re-pega la migración 7
(o vuelve a ejecutarla) para programar los 4 jobs.

### 2. Definir el secreto QR
El secreto **no** está en ninguna migración ni en el seed. Genéralo y guárdalo en dos lugares
con el **mismo** valor: `app_secrets` (para la RPC) y `QR_TOKEN_SECRET` en `.env.local`
(para firmar en la Etapa 3).

```bash
openssl rand -hex 32
```

```sql
insert into public.app_secrets (clave, valor)
values ('qr_token_secret', 'PEGA_AQUI_EL_HEX_DE_64_CARACTERES')
on conflict (clave) do update set valor = excluded.valor, actualizado_at = now();
```

(`openssl rand -hex 32` produce 64 caracteres hex = **256 bits** de entropía; como clave HMAC se usa el
**texto** de 64 caracteres, o sea 64 bytes UTF-8. `verificacion.sql` exige **al menos 64 caracteres**,
así que un valor hex de 64 es el mínimo aceptado.)

### 2b. Fijar la ventana del QR (45 s)
La ventana vive en dos lugares que **deben coincidir**: `qr_window_seconds` en `app_secrets`
(validación en la RPC) y `QR_WINDOW_SECONDS` en `.env.local` / Vercel (firma en el servidor).
Ambos van en `45`. Si la fila falta, la RPC usa `45` por defecto y coincide con `.env.example`,
pero es mejor dejarla explícita para que se vea en la base:

```sql
insert into public.app_secrets (clave, valor)
values ('qr_window_seconds', '45')
on conflict (clave) do update set valor = excluded.valor, actualizado_at = now();
```

Si cambias este valor, cambia también `QR_WINDOW_SECONDS` (y al revés): con valores distintos
la RPC rechaza todos los tokens como `token_expirado`.

### 3. Promover un administrador
El seed **no** crea admins. Tras registrar tu usuario, ejecuta en el SQL Editor:

```sql
update public.profiles
set rol = 'admin'
where id = (select id from auth.users where email = 'tu@email.com');
```

Esto funciona porque `proteger_rol` solo bloquea JWT `authenticated`/`anon`; el SQL Editor
corre sin JWT y por tanto puede cambiar el rol.

### 3b. Aplicar la migración 8 (Etapa 3)

1. Abre `20261110000000_consentimiento_y_scan.sql`, selecciona **solo** el
   `alter type public.resultado_scan add value if not exists 'sin_consentimiento';` y ejecútalo.
2. Ejecuta el resto del archivo (la RPC `registrar_consentimiento` y la nueva versión de
   `registrar_scan`).
3. Verifica que el enum quedó con el valor nuevo:

```sql
select unnest(enum_range(null::public.resultado_scan))::text as valor;
```

Si se ejecuta todo junto, Postgres responde `unsafe use of new value of enum type` y hay que repetir
el paso 1 por separado. Es idempotente: volver a ejecutarlo no cambia nada.

Usuarios que ya existían quedan con `consentimiento_at = NULL`, así que la app les pedirá aceptar el
aviso antes de marcar entrada/salida (`sin_consentimiento` hasta entonces).

### 3c. Configurar Auth en Supabase (Etapa 3)

En **Authentication → URL Configuration**:

- **Site URL**: `http://localhost:3000` en local, o el dominio de Vercel en producción.
- **Redirect URLs**: agrega `http://localhost:3000/auth/callback` y
  `https://<tu-dominio>/auth/callback`. Si faltan, Supabase rechaza el `emailRedirectTo` y el
  enlace mágico vuelve a la Site URL sin canjear el código.

En **Authentication → Providers → Email**:

- El **enlace mágico** funciona con el correo de Supabase, pero su plan gratuito limita los envíos
  por hora; para la demo conviene configurar SMTP propio (Resend) o usar la vía de contraseña.
- Con contraseña, deja **Confirm email** activo: así el registro no crea sesión hasta confirmar.

Rutas que expone la app en esta etapa: `/login`, `/auth/callback`, `/auth/signout` (solo `POST`),
`/api/consentimiento` (`POST`), `/qr` y `/api/qr/token` (`GET`, solo admin).

### 3d. Aplicar la migración 10 (horario semanal)

1. Pega `20261118000000_horario_semanal.sql` completo: crea `horarios_zona`, su RLS y la función
   `zona_abierta_en`, redefine `zona_abierta` como wrapper y actualiza `ocupacion_por_franja`.
   Es idempotente.
2. Pega el **bloque de horario semanal de `supabase/seed.sql`** (desde
   `-- Horario semanal de hub-providencia` hasta el `on conflict ... do update`): fija
   `hora_apertura = '08:30'`/`hora_cierre = '18:00'` en `zonas` (rango unión y fallback) e inserta
   las 5 filas de `horarios_zona` (lun–jue `08:30–18:00`, vie `08:30–17:00`). También es
   idempotente: volver a ejecutarlo actualiza las mismas filas.
3. Verifica:

```sql
select dia_semana, apertura, cierre
from public.horarios_zona h
join public.zonas z on z.id = h.zona_id
where z.slug = 'hub-providencia'
order by dia_semana;  -- 5 filas: 1..4 08:30-18:00, 5 08:30-17:00

select public.zona_abierta((select id from public.zonas where slug = 'hub-providencia'));
```

Una zona **sin** filas en `horarios_zona` sigue usando el horario único de `zonas`; un día sin
fila está cerrado (ver S-45 en `docs/decisiones-seguridad.md`).

### 4. Verificar
Ejecuta `supabase/verificacion.sql`. Debe terminar con `NOTICE: Verificación OK ...`.

## Simulación de datos (demo local)

`scripts/simular-ocupacion.ts` se ejecuta a mano, fuera de Next y con la `service_role`:

- crea filas en `auth.users` con correos `sim-NN@simulacion.invalid` (el trigger
  `on_auth_user_created` crea su fila en `profiles`);
- inserta sesiones **cerradas** en `sesiones` para 30 días civiles completos que terminan en la
  medianoche local de hoy;
- recalcula `snapshots_ocupacion` cada 5 min y deja `ocupacion_actual` coherente con
  `refrescar_ocupacion(zona)`.

**No** llena `eventos_scan` ni `resumen_diario`: la auditoría de escaneos solo la escribe la RPC
`registrar_scan` y los agregados diarios, el job de pg_cron `coworkflow_resumen_diario` (función
`cron_resumen_diario()`, 05:10 UTC). Por eso el dashboard nunca depende de esas dos tablas para las
cifras de la demo.

## Escalabilidad a otras zonas

El esquema ya es multi-zona: `zonas` tiene su propio `aforo_max`, umbrales, horario, timezone
y fila en `ocupacion_actual`; el QR está firmado por `zona_id`; los triggers y jobs iteran
sobre todas las zonas. Para sumar un espacio del Hub basta con `insert into zonas (...)`.

