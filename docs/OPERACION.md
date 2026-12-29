# Prestamype Monitor — operación

## Proyecto y rama

La carpeta oficial de trabajo es `E:\Personal proyects\prestamype-monitor` y la rama es `main`.
No se debe ejecutar `git commit`, `git push` ni trabajar desde otro checkout.

## Comandos frecuentes (PowerShell)

```powershell
Set-Location 'E:\Personal proyects\prestamype-monitor'
npm install
npm run typecheck
npm test
sam build --use-container
sam deploy --stack-name prestamype-monitor --resolve-s3 --region sa-east-1 --capabilities CAPABILITY_IAM --no-confirm-changeset --no-fail-on-empty-changeset
```

## Sesión Prestamype

```powershell
npm run auth:capture
```

Iniciar sesión manualmente, aceptar/seleccionar cookies y llegar a `/app/inversionista/oportunidades`.
La sesión se guarda cifrada en Parameter Store; nunca guardar credenciales en el repositorio.

## Monitor y escaneo

```powershell
.\scripts\activate-monitor.ps1
.\scripts\invoke-once.ps1
.\scripts\status-monitor.ps1
```

`invoke-once` solo encola un escaneo y no activa el monitor. Cada ciclo empieza en
`/app/inversionista/oportunidades`. El snapshot de `/app/inversionista/mis-inversiones`
se actualiza automáticamente como máximo una vez cada siete días; mientras tanto
se reutiliza para evaluar rápidamente las oportunidades. `evaluated` es la cantidad
de oportunidades que pasan los filtros y llegan a evaluación.

## Telegram

```powershell
npm run telegram:test
npm run telegram:list-chats
```

El bot debe tener permiso para enviar mensajes en el grupo. Se admiten destino privado y grupo.

Los comandos administrativos solo aceptan mensajes de `TELEGRAM_OWNER_ID` enviados desde su chat privado:

```text
/analizar CODIGO  Explica por qué una subasta alertó o no (código de Prestamype)
/estado       Estado y último error registrado
/sesionestado  Comprueba si existe sesión cifrada y si requiere recaptura
/actualizarportafolio  Fuerza la actualización de mis inversiones en el próximo ciclo
/escanear     Solicita un escaneo manual (con límites de seguridad)
/pausar       Desactiva el monitor
/reanudar     Activa el monitor si no hay una pausa de seguridad
/recuperar    Retira pausas recuperables y solicita un escaneo
```

`/recuperar` sirve después de una pausa por `SessionExpiredError`,
`SessionChallengeError` o `PageStructureError`. No puede renovar una sesión
expirada ni completar MFA: en ese caso se debe ejecutar `npm run auth:capture`,
volver a iniciar sesión y después usar `/recuperar`. Las pausas de coste o
límite de solicitudes permanecen bloqueadas y requieren revisión explícita.

Prestamype renueva la sesión cada 15 minutos con un token de un solo uso. Cuando
toca renovarla, la navegación dispone de 30 s (12 s en el resto) y, si aun así
vence, se espera la sesión nueva hasta 15 s más antes de cerrar el navegador. El
log `Navigation timed out while the session was due for renewal` indica si llegó
(`renewed`). Con `renewed: false` es probable que el siguiente escaneo pause el
monitor por `SessionExpiredError` y haya que repetir `npm run auth:capture`.

## Diagnóstico AWS

Resumen de los escaneos, una línea por cada uno, en hora de Lima:

```powershell
npm run logs            # última hora
npm run logs 5h         # también 30m, 2d… (se conservan 7 días)
npm run logs 20m detalle
```

`✅` terminó bien, `❌` falló (la línea dice si hay que hacer algo), `⏸️` no escaneó, `⏳` sigue en curso. `detalle` muestra los logs completos. Para consultar AWS directamente:

```powershell
aws cloudformation describe-stacks --stack-name prestamype-monitor --region sa-east-1
aws logs tail /aws/lambda/prestamype-monitor-scan --region sa-east-1 --since 10m --format short
```

Errores `PageStructureError` indican que cambió el DOM o faltan datos en la página. `ScanDeadlineError` indica que el ciclo agotó su límite seguro de navegador.

Si la tabla de oportunidades no aparece en 12 s, el ciclo reabre la página una vez. Si tampoco aparece, falla con `The opportunities table did not render` sin pausar el monitor: el siguiente ciclo lo reintenta. Solo se pausa por `PageStructureError (opportunitiesTable)` cuando hay filas visibles que ya no se pueden leer. El aviso `Wait budget ran out` incluye `state` con el número de tablas, filas y filas de carga.

También se pausa, con `PageStructureError (opportunitiesTable.rows)`, cuando el paginador anuncia oportunidades (`listed` en `state`) y no se reconoce ninguna fila: Prestamype cambió la página y reintentar no sirve. Pasó del 23 al 28/12/2026, cuando un rediseño quitó la clase `row_table--clickable` y los espacios entre elementos; las filas se reconocen ahora por sus celdas y no por su clase. Tras corregir el lector y desplegar, usar `/recuperar`.

El portafolio se lee completo o falla: si el paginador anuncia otra página y no se puede abrir, se conserva el portafolio guardado y se reintenta después.

Un HTTP 5xx de Prestamype se reintenta una vez y después falla con `Prestamype responded with HTTP 5xx` sin pausar el monitor.

Cada panel de detalle se acepta solo si su empresa coincide con la fila clicada. El panel que se está cerrando sigue en el DOM con su código de subasta, y leerlo guardaba la subasta de otra fila; ahora el cierre espera a que desaparezca y `Skipping opportunity detail` indica el `field` que faltó. `Wait budget ran out` para `panel` incluye `company`, la empresa del panel que quedó abierto.

## Flujo de validación

1. Ejecutar `npm run typecheck` y las pruebas.
2. Construir con `sam build --use-container`.
3. Desplegar a `sa-east-1`.
4. Ejecutar `invoke-once`.
5. Revisar logs buscando `Monitor scan completed` y confirmar Telegram.

### Modales consecutivos y superpuestos

El cierre también verifica si el botón tuvo efecto antes de descartar el icono como alternativa. Un clic sin excepción puede no activar el manejador del icono; la regresión de Chromium incluye un botón contenedor sin acción y un icono que sí cierra el modal.

El cierre selecciona la última capa visible y fija su identidad DOM antes de actuar. La espera comprueba ese mismo elemento: un selector dinámico de «primer modal visible» puede saltar al segundo y producir un falso `overlay.did-not-close`. Las pantallas de autenticación y consentimiento siguen requiriendo intervención.

El contenedor exterior `.generic-modal-overlay` tiene prioridad sobre cualquier
`role="dialog"` anidado: el exterior es el que recibe el clic de fondo. La
regresión también cubre un diálogo interior inerte.

Si una campaña ya clasificada como descartable ignora el clic de fondo, el
evento directo, el botón y el icono, el monitor retira únicamente ese nodo DOM
fijado y registra `Dismissible overlay removed after inert handlers`. Esta
salida nunca se aplica a CAPTCHA, inicio de sesión ni consentimiento manual.

Después de los modales, el selector seguro «Ordenar por» y su opción usan clic
forzado porque Vue puede mantener el control visible pero inestable mientras
termina de desmontar la campaña. Esto no se aplica a filas ni a controles de
inversión.

Un ciclo no inicia otro panel de detalle si quedan menos de 30 segundos de su
presupuesto. Devuelve y persiste lo ya procesado; las filas diferidas quedan
para la siguiente ejecución automática, evitando perder todo el ciclo por
`ScanDeadlineError`.

### Evaluación progresiva

La tabla descarta primero riesgo, moneda y retorno. Una oportunidad con una
alerta registrada nunca vuelve a abrirse, aunque cambie su monto o avance; una
oportunidad nunca alertada solo se reabre si cambian sus valores visibles.

Para candidatos restantes, el navegador abre primero `Invertir`. Solo abre
`Deudor` si los historiales desconocidos todavía podrían elevar el score hasta
`REVIEW`, y solo abre `Proveedor` si después de leer Deudor aún podría cambiar
la decisión. Los límites usan máximos conservadores para no descartar una
oportunidad potencialmente alertable.

El evento `Opportunities scanned` publica:

- `investTabs`: paneles cuya pestaña Invertir fue analizada.
- `debtorTabs`: pestañas Deudor realmente consultadas.
- `supplierTabs`: pestañas Proveedor realmente consultadas.
- `detailed`: oportunidades devueltas para evaluación; no equivale a alertas.

`alertsSent` continúa siendo el único contador de mensajes enviados.

Regresión local con Chromium: `npm exec vitest -- run tests/browser/modal-regression.test.ts`. Cubre campañas superpuestas, consecutivas, botón contenedor inerte y diálogo anidado. Tras desplegar, comprobar varios ciclos automáticos completos; una invocación `START` aislada no acredita un escaneo. Si hay pausa manual, los ciclos pueden terminar sin abrir el navegador.
