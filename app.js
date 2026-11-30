/**
 * ============================================================================
 * 1. CONFIGURACIÓN INICIAL Y DEPENDENCIAS
 * ============================================================================
 */
const express = require('express');
const path = require('path');
const dotenv = require('dotenv');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const puppeteer = require('puppeteer');
const nodemailer = require('nodemailer');
const ejs = require('ejs');
const { PDFDocument } = require('pdf-lib');

const { PrismaClient } = require('./prisma/generated/client');
const { verificarRol } = require('./middleware/auth');

dotenv.config();

const app = express();
const prisma = new PrismaClient();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Límite de 50MB para carga de fotos pesadas de auditoría y firmas
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(cookieParser());

// Caché ligera del panel admin (se limpia automáticamente en cualquier POST)
let cacheAdminPanel = { data: null, expira: 0 };
app.use((req, res, next) => {
    if (req.method === 'POST') {
        cacheAdminPanel = { data: null, expira: 0 };
    }
    next();
});

// Función auxiliar para evitar que peticiones a servidores GPS externos cuelguen la página
async function fetchConTimeout(url, options = {}, timeoutMs = 7000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        clearTimeout(timer);
        return response;
    } catch (error) {
        clearTimeout(timer);
        throw error;
    }
}

/**
 * ============================================================================
 * 2. RUTAS PÚBLICAS Y DE AUTENTICACIÓN (BLINDADAS PARA APP MÓVIL)
 * ============================================================================
 */
app.get('/', (req, res) => {
    res.redirect('/login');
});

app.get('/login', (req, res) => {
    res.render('login');
});

app.post('/login', async (req, res) => {
    try {
        const { documento, password } = req.body;

        const usuario = await prisma.usuario.findUnique({ where: { documento } });
        if (!usuario) {
            return res.render('login', { error: 'Documento o contraseña incorrectos' });
        }

        const esValida = await bcrypt.compare(password, usuario.password);
        if (!esValida) {
            return res.render('login', { error: 'Documento o contraseña incorrectos' });
        }

        // Token firmado por 180 días (6 meses)
        const token = jwt.sign(
            { id: usuario.id, nombre: usuario.nombre, rol: usuario.rol },
            process.env.JWT_SECRET || 'llave_de_respaldo_omega_2026',
            { expiresIn: '180d' }
        );

        const tiempo6Meses = 180 * 24 * 60 * 60 * 1000;

        // 🚨 CONFIGURACIÓN CRÍTICA PARA QUE LA PWA (APP MÓVIL) NO CIERRE LA SESIÓN 🚨
        res.cookie('jwt', token, {
            httpOnly: true,
            secure: true,      // OBLIGATORIO para móviles con PWA instalada
            path: '/',         // OBLIGATORIO para que el sistema no lo borre al salir
            sameSite: 'lax',
            maxAge: tiempo6Meses,
            expires: new Date(Date.now() + tiempo6Meses)
        });

        if (usuario.rol === 'admin') {
            return res.redirect('/admin');
        } else {
            return res.redirect('/panel-conductor');
        }
    } catch (error) {
        console.error(error);
        res.render('login', { error: 'Error interno del servidor' });
    }
});

app.get('/logout', (req, res) => {
    res.clearCookie('jwt');
    res.redirect('/login');
});

// Ruta para inicializar el sistema
app.get('/setup-admin', async (req, res) => {
    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash('Omega2026*', salt);

    await prisma.usuario.upsert({
        where: { documento: '1122141007' },
        update: { password: hash },
        create: { nombre: 'Yeison Uriel Vargas Vesga', documento: '1122141007', password: hash, rol: 'admin' }
    });

    await prisma.usuario.upsert({
        where: { documento: '1123087694' },
        update: { password: hash },
        create: { nombre: 'Maria Fernanda Ladino Vega', documento: '1123087694', password: hash, rol: 'admin' }
    });

    await prisma.usuario.upsert({
        where: { documento: '1000723660' },
        update: { password: hash },
        create: { nombre: 'Laura Camila Quintero', documento: '1000723660', password: hash, rol: 'admin' }
    });

    res.send(`
        <div style="text-align: center; padding: 50px; font-family: Arial;">
            <h1 style="color: #27ae60;">✅ Cuentas de Administrador Configuradas</h1>
            <p><strong>Yeison:</strong> Doc: 1122141007</p>
            <p><strong>Maria F:</strong> Doc: 1123087694</p>
            <p><strong>Laura C:</strong> Doc: 1000723660</p>
            <br><a href="/login" style="padding:10px 20px; background:#3498db; color:white; text-decoration:none; border-radius:5px;">Ir a Iniciar Sesión</a>
        </div>
    `);
});

/**
 * ============================================================================
 * 3. MÓDULO ADMINISTRATIVO (PANEL OPTIMIZADO Y CONDUCTORES)
 * ============================================================================
 */
app.get('/admin', verificarRol(['admin']), async (req, res) => {
    try {
        const ahora = Date.now();
        if (cacheAdminPanel.data && cacheAdminPanel.expira > ahora) {
            return res.render('admin', {
                title: 'Panel Administrativo',
                inspecciones: cacheAdminPanel.data,
                usuario: req.usuario
            });
        }

        const inspecciones = await prisma.inspeccion.findMany({
            where: { eliminado: false },
            include: {
                conductor: { select: { id: true, nombre: true, documento: true } },
                vehiculo: { select: { placa: true, tipo: true, modelo: true } }
            },
            orderBy: { fecha_apertura: 'desc' }
        });

        const inspeccionesProcesadas = inspecciones.map(insp => {
            const datos = insp.datos_chequeo || {};
            const items = datos.chequeo_items || {};

            let estadoBadge = 'Pendiente';
            let badgeClass = 'bg-warning text-dark';

            if (insp.estado === 'Finalizada') {
                const tieneDefectos = Object.values(items).includes('MALO') ||
                                      (datos.descripcion_defecto && datos.descripcion_defecto.trim() !== '');

                if (tieneDefectos) {
                    estadoBadge = 'Con defectos';
                    badgeClass = 'bg-danger text-white';
                } else {
                    estadoBadge = 'Aprobado';
                    badgeClass = 'bg-success text-white';
                }
            }

            // Conservar solo lo que usa la tabla y KPIs (descarta firmas Base64 pesadas de RAM)
            const datosLigeros = {
                kilometraje_final: datos.kilometraje_final || null,
                firma_coordinador_img: Boolean(datos.firma_coordinador_img),
                fecha_vencimiento_soat: datos.fecha_vencimiento_soat || '',
                fecha_revision: datos.fecha_revision || '',
                doc_poliza_rcc: datos.doc_poliza_rcc || '',
                doc_poliza_todo_riesgo: datos.doc_poliza_todo_riesgo || '',
                doc_tarjeta_operacion: datos.doc_tarjeta_operacion || '',
                chequeo_items: items
            };

            return {
                id: insp.id,
                estado: insp.estado,
                fecha_apertura: insp.fecha_apertura,
                fecha_cierre: insp.fecha_cierre,
                kilometraje_salida: insp.kilometraje_salida,
                vehiculo_placa: insp.vehiculo_placa,
                conductor: insp.conductor,
                vehiculo: insp.vehiculo,
                datos_chequeo: datosLigeros,
                estadoBadge,
                badgeClass,
                km_inicio: insp.kilometraje_salida,
                km_fin: datos.kilometraje_final || '---'
            };
        });

        cacheAdminPanel = { data: inspeccionesProcesadas, expira: ahora + 60000 };

        res.render('admin', {
            title: 'Panel Administrativo',
            inspecciones: inspeccionesProcesadas,
            usuario: req.usuario
        });
    } catch (error) {
        console.error(error);
        res.status(500).send('Error al cargar el panel de administración');
    }
});

app.get('/admin/conductores', verificarRol(['admin']), async (req, res) => {
    try {
        const conductores = await prisma.usuario.findMany({
            where: { rol: 'conductor' },
            orderBy: { nombre: 'asc' }
        });
        res.render('conductores', { title: 'Gestión de Conductores', conductores, error: req.query.error });
    } catch (error) {
        res.status(500).send('Error al cargar conductores');
    }
});

app.get('/admin/conductores/nuevo', verificarRol(['admin']), (req, res) => {
    res.render('crear-conductor', { title: 'Crear Conductor' });
});

app.post('/admin/conductores/nuevo', verificarRol(['admin']), async (req, res) => {
    try {
        const { nombre, documento, password } = req.body;
        const existe = await prisma.usuario.findUnique({ where: { documento } });
        if (existe) {
            return res.render('crear-conductor', { title: 'Crear Conductor', error: 'Ese número de documento ya está registrado.' });
        }
        const salt = await bcrypt.genSalt(10);
        const hashPassword = await bcrypt.hash(password, salt);

        await prisma.usuario.create({
            data: { nombre, documento, password: hashPassword, rol: 'conductor' }
        });
        res.redirect('/admin/conductores');
    } catch (error) {
        res.render('crear-conductor', { title: 'Crear Conductor', error: 'Error interno.' });
    }
});

app.get('/admin/conductores/editar/:id', verificarRol(['admin']), async (req, res) => {
    try {
        const conductor = await prisma.usuario.findUnique({ where: { id: parseInt(req.params.id) } });
        if (!conductor) return res.redirect('/admin/conductores');
        res.render('editar-conductor', { title: 'Editar Conductor', conductor });
    } catch (error) {
        res.status(500).send('Error al cargar formulario');
    }
});

app.post('/admin/conductores/editar/:id', verificarRol(['admin']), async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const { nombre, documento, password } = req.body;
        const dataActualizar = { nombre, documento };

        if (password && password.trim() !== '') {
            const salt = await bcrypt.genSalt(10);
            dataActualizar.password = await bcrypt.hash(password, salt);
        }

        await prisma.usuario.update({ where: { id }, data: dataActualizar });
        res.redirect('/admin/conductores');
    } catch (error) {
        res.redirect('/admin/conductores?error=Error+al+actualizar');
    }
});

app.post('/admin/conductores/eliminar/:id', verificarRol(['admin']), async (req, res) => {
    try {
        await prisma.usuario.delete({ where: { id: parseInt(req.params.id) } });
        res.redirect('/admin/conductores');
    } catch (error) {
        res.redirect('/admin/conductores?error=No+puedes+eliminar+a+este+conductor.');
    }
});


/**
 * ============================================================================
 * 4. MÓDULO CONDUCTOR: PANEL E INSPECCIÓN (CON PANTALLAS RESPONSIVE)
 * ============================================================================
 */
app.get('/panel-conductor', verificarRol(['conductor', 'admin']), async (req, res) => {
    try {
        const inspeccionActiva = await prisma.inspeccion.findFirst({
            where: { conductor_id: req.usuario.id, estado: 'En curso' },
            orderBy: { fecha_apertura: 'desc' }
        });

        res.render('panel-conductor', { usuario: req.usuario, inspeccionActiva });
    } catch (error) {
        console.error(error);
        res.status(500).send('Error al cargar panel del conductor');
    }
});

app.get('/inspeccion', verificarRol(['conductor', 'admin']), (req, res) => {
    const fechaHoy = new Date().toISOString().split('T')[0];
    res.render('inspeccion', {
        title: 'Inspección Preoperacional',
        appName: 'Transporte SST',
        appVersion: '1.0.0',
        today: fechaHoy,
        formatoCodigo: 'SST-F-01',
        usuarioActual: req.usuario
    });
});

app.post('/inspeccion/inicio', verificarRol(['conductor', 'admin']), async (req, res) => {
    try {
        const { placa, tipo_vehiculo, empresa, nombre_conductor, licencia_conductor, categoria_licencia, vigencia_licencia, modelo, kilometraje_entrada, cc_conductor, firma_conductor_base64, observaciones_generales, descripcion_defecto, ...restoDelFormulario } = req.body;

        let vehiculo = await prisma.vehiculo.findUnique({ where: { placa: placa.toUpperCase() } });
        if (!vehiculo) {
            vehiculo = await prisma.vehiculo.create({ data: { placa: placa.toUpperCase(), tipo: tipo_vehiculo || 'Otro', modelo: modelo || '' } });
        }

        let conductor = await prisma.usuario.findUnique({ where: { documento: cc_conductor } });

        if (!conductor) {
            const urlDestino = req.usuario.rol === 'admin' ? '/admin' : '/panel-conductor';
            return res.status(400).send(`<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
    <title>Conductor no encontrado | OmegaGroup</title>
    <style>
        * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
        body { margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center; background: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 20px 16px; }
        .card { background: #fff; width: 100%; max-width: 400px; border-radius: 20px; border-top: 6px solid #e50914; box-shadow: 0 14px 32px rgba(15,23,42,0.10); padding: 34px 24px 26px; text-align: center; }
        h1 { margin: 0 0 10px; font-size: 1.5rem; font-weight: 800; color: #0f172a; }
        p { margin: 0 0 22px; font-size: 0.95rem; color: #64748b; line-height: 1.45; }
        .btn-back { display: flex; align-items: center; justify-content: center; width: 100%; min-height: 52px; background: #0f172a; color: #fff; text-decoration: none; font-weight: 700; font-size: 1rem; border-radius: 12px; }
    </style>
</head>
<body>
    <div class="card">
        <h1>Conductor no encontrado</h1>
        <p>No existe un conductor registrado con el documento <strong>${cc_conductor || ''}</strong>. Verifica el número e intenta de nuevo.</p>
        <a href="${urlDestino}" class="btn-back">Volver a Mi Panel</a>
    </div>
</body>
</html>`);
        }

        const nuevaInspeccion = await prisma.inspeccion.create({
            data: {
                estado: 'En curso',
                kilometraje_salida: parseInt(kilometraje_entrada),
                conductor_id: conductor.id,
                vehiculo_placa: vehiculo.placa,
                datos_chequeo: { empresa, licencia_conductor, categoria_licencia, vigencia_licencia, firma_conductor: firma_conductor_base64, observaciones_generales, descripcion_defecto, chequeo_items: restoDelFormulario }
            }
        });

        const urlDestino = req.usuario.rol === 'admin' ? '/admin' : '/panel-conductor';
        res.send(`<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
    <title>Inspección Registrada | OmegaGroup</title>
    <style>
        * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
        body {
            margin: 0;
            min-height: 100dvh;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            background: #f1f5f9;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
            padding: 20px 16px;
        }
        .card {
            background: #ffffff;
            width: 100%;
            max-width: 400px;
            border-radius: 20px;
            border-top: 6px solid #10b981;
            box-shadow: 0 14px 32px rgba(15, 23, 42, 0.10);
            padding: 34px 24px 26px;
            text-align: center;
            animation: pop 0.35s ease-out;
        }
        .icon-wrap {
            width: 86px;
            height: 86px;
            border-radius: 50%;
            background: #ecfdf5;
            display: flex;
            align-items: center;
            justify-content: center;
            margin: 0 auto 18px;
        }
        h1 { margin: 0 0 8px; font-size: 1.6rem; font-weight: 800; color: #0f172a; letter-spacing: -0.02em; }
        p { margin: 0 0 22px; font-size: 0.96rem; color: #64748b; line-height: 1.45; }
        .info-box {
            background: #f8fafc;
            border: 1px solid #e2e8f0;
            border-radius: 12px;
            padding: 12px 16px;
            margin-bottom: 24px;
        }
        .info-row {
            display: flex;
            justify-content: space-between;
            padding: 6px 0;
            font-size: 0.92rem;
            border-bottom: 1px solid #e2e8f0;
        }
        .info-row:last-child { border-bottom: none; }
        .info-row span { color: #64748b; font-weight: 600; }
        .info-row strong { color: #0f172a; font-weight: 800; }
        .btn-back {
            display: flex;
            align-items: center;
            justify-content: center;
            width: 100%;
            min-height: 54px;
            background: #0f172a;
            color: #ffffff;
            text-decoration: none;
            font-weight: 700;
            font-size: 1rem;
            border-radius: 12px;
            box-shadow: 0 4px 12px rgba(15, 23, 42, 0.2);
        }
        .btn-back:active { transform: scale(0.98); background: #1e293b; }
        .foot { margin-top: 16px; font-size: 0.75rem; color: #94a3b8; font-weight: 600; }
        @keyframes pop { from { opacity: 0; transform: scale(0.94); } to { opacity: 1; transform: scale(1); } }
    </style>
</head>
<body>
    <div class="card">
        <div class="icon-wrap">
            <svg viewBox="0 0 24 24" width="46" height="46" fill="none" stroke="#10b981" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
                <polyline points="22 4 12 14.01 9 11.01"></polyline>
            </svg>
        </div>
        <h1>¡Inspección Registrada!</h1>
        <p>Tu preoperacional quedó guardada correctamente y la jornada ya se encuentra activa.</p>
        <div class="info-box">
            <div class="info-row"><span>Ticket</span><strong>#${String(nuevaInspeccion.id).padStart(4, '0')}</strong></div>
            <div class="info-row"><span>Vehículo</span><strong>${vehiculo.placa}</strong></div>
            <div class="info-row"><span>Km Salida</span><strong>${nuevaInspeccion.kilometraje_salida} km</strong></div>
        </div>
        <a href="${urlDestino}" class="btn-back">Volver a Mi Panel</a>
    </div>
    <div class="foot">OMEGAGROUP SAS · SST</div>
</body>
</html>`);
    } catch (error) {
        console.error(error);
        res.status(500).send('Error al guardar inspección');
    }
});

// MOSTRAR FORMULARIO DE CIERRE DE JORNADA (GET)
app.get('/inspeccion/cierre/:id', verificarRol(['conductor', 'admin']), async (req, res) => {
    try {
        const idInspeccion = parseInt(req.params.id);
        const inspeccion = await prisma.inspeccion.findUnique({
            where: { id: idInspeccion },
            include: { vehiculo: true, conductor: true }
        });

        if (!inspeccion) return res.status(404).send('Inspección no encontrada');
        if (inspeccion.estado === 'Finalizada') {
            return res.redirect(req.usuario.rol === 'admin' ? '/admin' : '/panel-conductor');
        }

        res.render('cierre', { title: 'Cierre de Jornada', appName: 'Transporte SST', inspeccion });
    } catch (error) {
        console.error(error);
        res.status(500).send('Error al cargar la inspección');
    }
});

// PROCESAR CIERRE DE JORNADA Y MOSTRAR PANTALLA RESPONSIVE (POST)
app.post('/inspeccion/cierre/:id', verificarRol(['conductor', 'admin']), async (req, res) => {
    try {
        const idInspeccion = parseInt(req.params.id);
        const { kilometraje_final, novedades } = req.body;
        const inspeccionActual = await prisma.inspeccion.findUnique({ where: { id: idInspeccion } });

        if (!inspeccionActual) return res.status(404).send('Inspección no encontrada');

        let datosChequeoActualizados = inspeccionActual.datos_chequeo || {};
        datosChequeoActualizados.kilometraje_final = parseFloat(kilometraje_final);

        await prisma.inspeccion.update({
            where: { id: idInspeccion },
            data: { estado: 'Finalizada', fecha_cierre: new Date(), novedades_cierre: novedades || 'Sin novedades', datos_chequeo: datosChequeoActualizados }
        });

        const urlDestino = req.usuario.rol === 'admin' ? '/admin' : '/panel-conductor';
        res.send(`<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
    <title>Jornada Cerrada | OmegaGroup</title>
    <style>
        * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
        body {
            margin: 0;
            min-height: 100dvh;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            background: #f1f5f9;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
            padding: 20px 16px;
        }
        .card {
            background: #ffffff;
            width: 100%;
            max-width: 400px;
            border-radius: 20px;
            border-top: 6px solid #f59e0b;
            box-shadow: 0 14px 32px rgba(15, 23, 42, 0.10);
            padding: 34px 24px 26px;
            text-align: center;
            animation: pop 0.35s ease-out;
        }
        .icon-wrap {
            width: 86px;
            height: 86px;
            border-radius: 50%;
            background: #fffbeb;
            display: flex;
            align-items: center;
            justify-content: center;
            margin: 0 auto 18px;
        }
        h1 { margin: 0 0 8px; font-size: 1.6rem; font-weight: 800; color: #0f172a; letter-spacing: -0.02em; }
        p { margin: 0 0 22px; font-size: 0.96rem; color: #64748b; line-height: 1.45; }
        .info-box {
            background: #f8fafc;
            border: 1px solid #e2e8f0;
            border-radius: 12px;
            padding: 12px 16px;
            margin-bottom: 24px;
        }
        .info-row {
            display: flex;
            justify-content: space-between;
            padding: 6px 0;
            font-size: 0.92rem;
            border-bottom: 1px solid #e2e8f0;
        }
        .info-row:last-child { border-bottom: none; }
        .info-row span { color: #64748b; font-weight: 600; }
        .info-row strong { color: #0f172a; font-weight: 800; }
        .btn-back {
            display: flex;
            align-items: center;
            justify-content: center;
            width: 100%;
            min-height: 54px;
            background: #0f172a;
            color: #ffffff;
            text-decoration: none;
            font-weight: 700;
            font-size: 1rem;
            border-radius: 12px;
            box-shadow: 0 4px 12px rgba(15, 23, 42, 0.2);
        }
        .btn-back:active { transform: scale(0.98); background: #1e293b; }
        .foot { margin-top: 16px; font-size: 0.75rem; color: #94a3b8; font-weight: 600; }
        @keyframes pop { from { opacity: 0; transform: scale(0.94); } to { opacity: 1; transform: scale(1); } }
    </style>
</head>
<body>
    <div class="card">
        <div class="icon-wrap">
            <svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="#f59e0b" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"></path>
                <line x1="4" y1="22" x2="4" y2="15"></line>
            </svg>
        </div>
        <h1>¡Jornada Cerrada!</h1>
        <p>El kilometraje de llegada se registró con éxito y tu turno quedó finalizado.</p>
        <div class="info-box">
            <div class="info-row"><span>Vehículo</span><strong>${inspeccionActual.vehiculo_placa}</strong></div>
            <div class="info-row"><span>Km Salida</span><strong>${inspeccionActual.kilometraje_salida} km</strong></div>
            <div class="info-row"><span>Km Llegada</span><strong>${kilometraje_final} km</strong></div>
        </div>
        <a href="${urlDestino}" class="btn-back">Volver a Mi Panel</a>
    </div>
    <div class="foot">OMEGAGROUP SAS · SST</div>
</body>
</html>`);
    } catch (error) {
        console.error(error);
        res.status(500).send('Error al cerrar la jornada');
    }
});


/**
 * ============================================================================
 * 5. MÓDULO ADMINISTRATIVO: DETALLES, FIRMA MASIVA Y EDICIÓN
 * ============================================================================
 */
app.get('/admin/inspeccion/detalle/:id', verificarRol(['admin']), async (req, res) => {
    try {
        const insp = await prisma.inspeccion.findUnique({
            where: { id: parseInt(req.params.id) },
            include: { conductor: true, vehiculo: true }
        });
        if (!insp) return res.redirect('/admin');

        let resumen = { buenos: 0, malos: 0, na: 0 };
        const items = insp.datos_chequeo?.chequeo_items || {};
        for (const key in items) {
            if (items[key] === 'BUENO') resumen.buenos++;
            if (items[key] === 'MALO') resumen.malos++;
            if (items[key] === 'NA') resumen.na++;
        }
        res.render('detalle-inspeccion', { title: 'Detalle Inspección', insp, resumen });
    } catch (error) {
        res.status(500).send('Error al cargar detalle');
    }
});

app.get('/admin/inspeccion/editar/:id', verificarRol(['admin']), async (req, res) => {
    try {
        const insp = await prisma.inspeccion.findUnique({
            where: { id: parseInt(req.params.id) },
            include: { vehiculo: true, conductor: true }
        });
        if (!insp) return res.redirect('/admin');
        res.render('editar-inspeccion', { title: 'Editar Inspección', insp });
    } catch (error) {
        res.status(500).send('Error al cargar edición');
    }
});

app.post('/admin/inspeccion/editar/:id', verificarRol(['admin']), async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const inspActual = await prisma.inspeccion.findUnique({ where: { id } });
        let datos = inspActual.datos_chequeo || {};

        const {
            empresa, licencia_conductor, categoria_licencia, vigencia_licencia,
            doc_licencia_transito, fecha_vencimiento_soat, doc_poliza_rcc,
            doc_poliza_todo_riesgo, doc_tarjeta_operacion, fecha_revision, fecha_cambio_aceite,
            kilometraje_salida, kilometraje_final, observaciones_generales, descripcion_defecto,
            firma_coordinador_base64, ...chequeo_items
        } = req.body;

        if (empresa !== undefined) datos.empresa = empresa;
        if (licencia_conductor !== undefined) datos.licencia_conductor = licencia_conductor;
        if (categoria_licencia !== undefined) datos.categoria_licencia = categoria_licencia;
        if (vigencia_licencia !== undefined) datos.vigencia_licencia = vigencia_licencia;
        if (doc_licencia_transito !== undefined) datos.doc_licencia_transito = doc_licencia_transito;
        if (fecha_vencimiento_soat !== undefined) datos.fecha_vencimiento_soat = fecha_vencimiento_soat;
        if (doc_poliza_rcc !== undefined) datos.doc_poliza_rcc = doc_poliza_rcc;
        if (doc_poliza_todo_riesgo !== undefined) datos.doc_poliza_todo_riesgo = doc_poliza_todo_riesgo;
        if (doc_tarjeta_operacion !== undefined) datos.doc_tarjeta_operacion = doc_tarjeta_operacion;
        if (fecha_revision !== undefined) datos.fecha_revision = fecha_revision;
        if (fecha_cambio_aceite !== undefined) datos.fecha_cambio_aceite = fecha_cambio_aceite;
        if (observaciones_generales !== undefined) datos.observaciones_generales = observaciones_generales;
        if (descripcion_defecto !== undefined) datos.descripcion_defecto = descripcion_defecto;
        if (kilometraje_final) datos.kilometraje_final = parseFloat(kilometraje_final);

        datos.chequeo_items = { ...datos.chequeo_items, ...chequeo_items };

        if (firma_coordinador_base64) {
            datos.firma_coordinador_img = firma_coordinador_base64;
            datos.nombre_coordinador = req.usuario.nombre;
            datos.cc_coordinador = req.usuario.documento;
        }

        await prisma.inspeccion.update({
            where: { id },
            data: { kilometraje_salida: parseInt(kilometraje_salida), datos_chequeo: datos }
        });

        res.redirect('/admin');
    } catch (error) {
        res.status(500).send('Error al guardar cambios');
    }
});

app.post('/admin/inspeccion/eliminar/:id', verificarRol(['admin']), async (req, res) => {
    try {
        await prisma.inspeccion.update({
            where: { id: parseInt(req.params.id) },
            data: { eliminado: true }
        });
        res.redirect('/admin');
    } catch (error) {
        res.status(500).send('Error al eliminar');
    }
});

// FIRMA MASIVA DE INSPECCIONES
app.post('/admin/inspeccion/firma-masiva', verificarRol(['admin']), async (req, res) => {
    try {
        const { ids, firma_base64 } = req.body;

        if (!ids || ids.length === 0 || !firma_base64) {
            return res.status(400).json({ success: false, message: 'Faltan datos o no hay inspecciones seleccionadas.' });
        }

        const adminNombre = req.usuario.nombre;
        const adminDoc = req.usuario.documento;

        for (const id of ids) {
            const insp = await prisma.inspeccion.findUnique({ where: { id: parseInt(id) } });

            if (insp) {
                let datos = insp.datos_chequeo || {};
                datos.firma_coordinador_img = firma_base64;
                datos.nombre_coordinador = adminNombre;
                datos.cc_coordinador = adminDoc;

                await prisma.inspeccion.update({
                    where: { id: parseInt(id) },
                    data: { datos_chequeo: datos }
                });
            }
        }

        res.json({ success: true, message: `${ids.length} inspecciones firmadas exitosamente.` });
    } catch (error) {
        console.error('Error en firma masiva:', error);
        res.status(500).json({ success: false, message: 'Error interno al firmar.' });
    }
});


/**
 * ============================================================================
 * 6. MÓDULO EXPORTACIÓN PDF (INDIVIDUAL, MAESTRO Y DESCARGA MASIVA UNIFICADA)
 * ============================================================================
 */

// Bloqueo para evitar que dos descargas masivas simultáneas agoten la RAM del servidor
let pdfMasivoEnProceso = false;

// Opciones de Chromium optimizadas para contenedores Docker / Easypanel
const PUPPETEER_LAUNCH_OPTIONS = {
    headless: true,
    args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--disable-extensions',
        '--disable-background-networking'
    ]
};

// Traductor compartido (blindado contra nulos) para PDF individual y masivo
function construirDatosPdfInspeccion(insp, usuarioAdmin) {
    const datos = insp.datos_chequeo || {};
    const items = datos.chequeo_items || {};

    let total_bueno = 0, total_malo = 0, total_na = 0;
    for (const key in items) {
        if (items[key] === 'BUENO') total_bueno++;
        if (items[key] === 'MALO') total_malo++;
        if (items[key] === 'NA') total_na++;
    }

    let estadoReal = 'pendiente';
    if (insp.estado === 'Finalizada') {
        if (total_malo > 0 || (datos.descripcion_defecto && datos.descripcion_defecto.trim() !== '')) {
            estadoReal = 'con_defectos';
        } else {
            estadoReal = 'aprobado';
        }
    }

    const nombreConductor = insp.conductor?.nombre || 'Sin asignar';
    const docConductor = insp.conductor?.documento || '';

    const inspeccionFormateada = {
        id: insp.id,
        placa: insp.vehiculo_placa || '',
        codigo_inspeccion: insp.id,
        fecha_inspeccion: insp.fecha_apertura,
        hora_inspeccion: insp.fecha_apertura
            ? new Date(insp.fecha_apertura).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })
            : '',
        hora_salida: insp.fecha_cierre
            ? new Date(insp.fecha_cierre).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })
            : '',
        estado: estadoReal,
        nombre_conductor: nombreConductor,
        cc_conductor: docConductor,
        tipo_vehiculo: insp.vehiculo?.tipo || '',
        licencia_conductor: datos.licencia_conductor || items.licencia_conductor || '',
        categoria_licencia: datos.categoria_licencia || items.categoria_licencia || '',
        modelo_vehiculo: insp.vehiculo?.modelo || '',
        empresa: datos.empresa || items.empresa || '',
        vigencia_licencia: datos.vigencia_licencia || items.vigencia_licencia || '',
        doc_licencia_transito: datos.doc_licencia_transito || items.doc_licencia_transito || '',
        fecha_vencimiento_soat: datos.fecha_vencimiento_soat || items.fecha_vencimiento_soat || '',
        fecha_revision: datos.fecha_revision || items.fecha_revision || '',
        doc_poliza_rcc: datos.doc_poliza_rcc || items.doc_poliza_rcc || '',
        doc_poliza_todo_riesgo: datos.doc_poliza_todo_riesgo || items.doc_poliza_todo_riesgo || '',
        doc_tarjeta_operacion: datos.doc_tarjeta_operacion || items.doc_tarjeta_operacion || '',
        fecha_cambio_aceite: datos.fecha_cambio_aceite || items.fecha_cambio_aceite || '',
        kilometraje_entrada: insp.kilometraje_salida || 0,
        kilometraje_salida: datos.kilometraje_final || '',
        distancia_recorrida: datos.kilometraje_final
            ? (parseFloat(datos.kilometraje_final) - parseFloat(insp.kilometraje_salida || 0)).toFixed(1)
            : 0,
        total_bueno,
        total_malo,
        total_na,
        observaciones_generales: datos.observaciones_generales || '',
        tiene_defectos: (total_malo > 0 || items.defecto_frontal || items.defecto_trasero || items.defecto_lateral_izq || items.defecto_lateral_der || items.defecto_motor || items.defecto_chasis || datos.descripcion_defecto) ? 1 : 0,
        defecto_frontal: !!items.defecto_frontal,
        defecto_trasero: !!items.defecto_trasero,
        defecto_lateral_izq: !!items.defecto_lateral_izq,
        defecto_lateral_der: !!items.defecto_lateral_der,
        defecto_motor: !!items.defecto_motor,
        defecto_chasis: !!items.defecto_chasis,
        descripcion_defecto: datos.descripcion_defecto || '',
        firma_conductor: datos.firma_conductor || '',
        nombre_firma_conductor: datos.nombre_firma_conductor || nombreConductor,
        firma_coordinador_img: datos.firma_coordinador_img || null,
        firma_coordinador: datos.nombre_coordinador || usuarioAdmin?.nombre || '',
        cc_coordinador: datos.cc_coordinador || usuarioAdmin?.documento || ''
    };

    const categorias = {
        niveles: [
            { label: 'Líquido refrigerante', valor: items.nivel_refrigerante, obs: items.obs_nivel_refrigerante },
            { label: 'Líquido de frenos', valor: items.nivel_frenos, obs: items.obs_nivel_frenos },
            { label: 'Aceite motor', valor: items.nivel_aceite, obs: items.obs_nivel_aceite },
            { label: 'Líquido hidráulico', valor: items.nivel_hidraulico, obs: items.obs_nivel_hidraulico },
            { label: 'Agua limpiavidrios', valor: items.nivel_agua, obs: items.obs_nivel_agua }
        ],
        pedales: [
            { label: 'Acelerador', valor: items.pedal_acelerador, obs: items.obs_pedal_acelerador },
            { label: 'Clutch/Embrague', valor: items.pedal_clutch, obs: items.obs_pedal_clutch },
            { label: 'Freno', valor: items.pedal_freno, obs: items.obs_pedal_freno }
        ],
        luces: [
            { label: 'Luces principales', valor: items.luz_principales, obs: items.obs_luz_principales },
            { label: 'Direccionales', valor: items.luz_direccionales, obs: items.obs_luz_direccionales },
            { label: 'Estacionarias', valor: items.luz_estacionarias, obs: items.obs_luz_estacionarias },
            { label: 'Stops/Frenos', valor: items.luz_stops, obs: items.obs_luz_stops },
            { label: 'Testigos tablero', valor: items.luz_testigos, obs: items.obs_luz_testigos },
            { label: 'Luz reversa', valor: items.luz_reversa, obs: items.obs_luz_reversa },
            { label: 'Luces internas', valor: items.luz_internas, obs: items.obs_luz_internas }
        ],
        equipo: [
            { label: 'Extintor', valor: items.equipo_extintor, obs: items.obs_equipo_extintor },
            { label: 'Fecha Venc. Extintor', valor: items.equipo_fecha_extintor, obs: items.obs_equipo_fecha_extintor },
            { label: 'Llanta de repuesto', valor: items.equipo_llanta, obs: items.obs_equipo_llanta },
            { label: 'Señales reflectivas', valor: items.equipo_senales, obs: items.obs_equipo_senales },
            { label: 'Caja herramientas', valor: items.equipo_herramientas, obs: items.obs_equipo_herramientas },
            { label: 'Botiquín', valor: items.equipo_botiquin, obs: items.obs_equipo_botiquin },
            { label: 'Kit de Carreteras', valor: items.equipo_carreteras, obs: items.obs_equipo_carreteras },
            { label: 'Kit Ambiental', valor: items.equipo_ambiental, obs: items.obs_equipo_ambiental }
        ],
        varios: [
            { label: 'Llantas', valor: items.varios_llantas, obs: items.obs_varios_llantas },
            { label: 'Batería', valor: items.varios_bateria, obs: items.obs_varios_bateria },
            { label: 'Rines', valor: items.varios_rines, obs: items.obs_varios_rines },
            { label: 'Cinturones', valor: items.varios_cinturones, obs: items.obs_varios_cinturones },
            { label: 'Espejos', valor: items.varios_espejos, obs: items.obs_varios_espejos }
        ]
    };

    return { inspeccionFormateada, categorias };
}

// Motor unificado de descarga masiva: renderiza cada informe con views/pdf-template.ejs
// intacto y los une en un solo PDF con pdf-lib (sin romper el tamaño de hoja única)
async function generarPdfUnificadoInspecciones(req, res, filtros) {
    let browser = null;
    const respondeJson = req.method === 'POST';

    if (pdfMasivoEnProceso) {
        const msg = 'Ya hay una descarga masiva en proceso. Espera unos segundos e intenta de nuevo.';
        return respondeJson ? res.status(429).json({ message: msg }) : res.status(429).send(msg);
    }

    pdfMasivoEnProceso = true;

    try {
        const { ids, fechaInicio, fechaFin, placa, mes, conductorId, conductor } = filtros;
        const whereClause = { eliminado: false };

        let idsNormalizados = [];
        if (Array.isArray(ids) && ids.length > 0) {
            idsNormalizados = ids.map(id => parseInt(id, 10)).filter(n => !isNaN(n));
        } else if (typeof ids === 'string' && ids.trim() !== '') {
            idsNormalizados = ids.split(',').map(id => parseInt(id.trim(), 10)).filter(n => !isNaN(n));
        }

        if (idsNormalizados.length > 0) {
            whereClause.id = { in: idsNormalizados };
        } else {
            if (placa && placa !== 'TODAS' && placa !== 'TODOS' && placa.trim() !== '') {
                whereClause.vehiculo_placa = placa.trim().toUpperCase();
            }

            if (conductorId && conductorId !== 'TODOS' && String(conductorId).trim() !== '') {
                const parsedCondId = parseInt(conductorId, 10);
                if (!isNaN(parsedCondId)) whereClause.conductor_id = parsedCondId;
            } else if (conductor && conductor !== 'TODOS' && conductor !== 'Todos' && conductor.trim() !== '') {
                whereClause.conductor = { nombre: conductor.trim() };
            }

            if (fechaInicio && fechaFin) {
                whereClause.fecha_apertura = {
                    gte: new Date(`${fechaInicio}T00:00:00-05:00`),
                    lte: new Date(`${fechaFin}T23:59:59-05:00`)
                };
            } else if (mes && mes !== 'TODOS' && mes !== 'Todos' && String(mes).trim() !== '') {
                const mesStr = String(mes).trim();
                let anio, numMes;
                if (/^\d{4}-\d{1,2}$/.test(mesStr)) {
                    [anio, numMes] = mesStr.split('-').map(Number);
                } else {
                    anio = new Date().getFullYear();
                    numMes = parseInt(mesStr, 10);
                }
                if (anio && numMes >= 1 && numMes <= 12) {
                    const ultimoDia = new Date(anio, numMes, 0).getDate();
                    const mesPad = String(numMes).padStart(2, '0');
                    whereClause.fecha_apertura = {
                        gte: new Date(`${anio}-${mesPad}-01T00:00:00-05:00`),
                        lte: new Date(`${anio}-${mesPad}-${String(ultimoDia).padStart(2, '0')}T23:59:59-05:00`)
                    };
                }
            } else if (!whereClause.vehiculo_placa && !whereClause.conductor_id && !whereClause.conductor) {
                const msg = 'Debe seleccionar un mes, un rango de fechas o al menos una inspección.';
                return respondeJson ? res.status(400).json({ message: msg }) : res.status(400).send(msg);
            }
        }

        const inspecciones = await prisma.inspeccion.findMany({
            where: whereClause,
            include: { conductor: true, vehiculo: true },
            orderBy: { fecha_apertura: 'asc' }
        });

        if (inspecciones.length === 0) {
            const msg = 'No hay inspecciones registradas con los filtros seleccionados.';
            return respondeJson
                ? res.status(404).json({ message: msg })
                : res.send(`<h2 style="text-align:center; padding:50px; font-family:Arial;">${msg}</h2>`);
        }

        if (inspecciones.length > 80) {
            const msg = `Se encontraron ${inspecciones.length} inspecciones. Por favor filtra por placa y mes (máximo 80 páginas por PDF).`;
            return respondeJson
                ? res.status(400).json({ message: msg })
                : res.status(400).send(`<h2 style="text-align:center; padding:50px; font-family:Arial;">${msg}</h2>`);
        }

        let logoSrc = '';
        try {
            const logoPath = path.join(__dirname, 'public/images/logo.png');
            if (fs.existsSync(logoPath)) {
                logoSrc = `data:image/png;base64,${fs.readFileSync(logoPath).toString('base64')}`;
            }
        } catch (e) {}

        const templatePath = path.join(__dirname, 'views/pdf-template.ejs');
        const fechaImpresion = new Date().toLocaleString('es-ES');

        browser = await puppeteer.launch(PUPPETEER_LAUNCH_OPTIONS);
        let page = await browser.newPage();

        const pdfUnificado = await PDFDocument.create();

        for (let i = 0; i < inspecciones.length; i++) {
            // Reciclar pestaña cada 10 informes para liberar RAM acumulada en Docker
            if (i > 0 && i % 10 === 0) {
                await page.close().catch(() => {});
                page = await browser.newPage();
            }

            const insp = inspecciones[i];
            const { inspeccionFormateada, categorias } = construirDatosPdfInspeccion(insp, req.usuario);

            const html = await ejs.renderFile(templatePath, {
                inspeccion: inspeccionFormateada,
                categorias,
                logoSrc,
                fechaImpresion,
                adminSolicitante: req.usuario?.nombre || 'Administrador',
                formatoCodigo: 'SST-F-01'
            });

            await page.setContent(html, { waitUntil: 'load', timeout: 60000 });

            // Exactamente la misma configuración del PDF individual (1 hoja Letter, margen 10px)
            const pdfIndividualBytes = await page.pdf({
                format: 'Letter',
                printBackground: true,
                margin: { top: '10px', right: '10px', bottom: '10px', left: '10px' },
                timeout: 60000
            });

            const docTemporal = await PDFDocument.load(pdfIndividualBytes);
            const paginasCopiadas = await pdfUnificado.copyPages(docTemporal, docTemporal.getPageIndices());
            paginasCopiadas.forEach(p => pdfUnificado.addPage(p));
        }

        const pdfFinalBytes = await pdfUnificado.save();

        const rawPlaca = (placa && placa !== 'TODAS' && placa !== 'TODOS')
            ? placa.trim().toUpperCase()
            : (new Set(inspecciones.map(i => i.vehiculo_placa)).size === 1
                ? inspecciones[0].vehiculo_placa
                : 'Flota');
        const rawPeriodo = (fechaInicio && fechaFin)
            ? `${fechaInicio}_al_${fechaFin}`
            : (mes ? `Mes_${mes}` : 'Seleccion');

        const etiquetaPlaca = String(rawPlaca).replace(/[^a-zA-Z0-9_-]/g, '');
        const etiquetaPeriodo = String(rawPeriodo).replace(/[^a-zA-Z0-9_-]/g, '');
        const nombreArchivo = `Inspecciones_${etiquetaPlaca}_${etiquetaPeriodo}_${inspecciones.length}pags.pdf`;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${nombreArchivo}"`);
        res.end(Buffer.from(pdfFinalBytes));

    } catch (error) {
        console.error('Error generando PDF unificado:', error);
        const detalle = error?.message || 'Error desconocido';
        if (respondeJson) {
            res.status(500).json({ message: `Error al generar el PDF unificado: ${detalle}` });
        } else {
            res.status(500).send(`Error al generar el Libro Detallado PDF: ${detalle}`);
        }
    } finally {
        if (browser) {
            await browser.close().catch(() => {});
        }
        pdfMasivoEnProceso = false;
    }
}

app.get('/admin/inspeccion/reporte-maestro', verificarRol(['admin']), async (req, res) => {
    let browser = null;
    try {
        const { fechaInicio, fechaFin, placa } = req.query;
        if (!fechaInicio || !fechaFin) return res.status(400).send("Debe seleccionar fechas.");

        const startDate = new Date(fechaInicio + 'T00:00:00');
        const endDate = new Date(fechaFin + 'T23:59:59');

        let whereClause = { eliminado: false, fecha_apertura: { gte: startDate, lte: endDate } };
        if (placa && placa !== 'TODAS') whereClause.vehiculo_placa = placa;

        const inspecciones = await prisma.inspeccion.findMany({
            where: whereClause,
            include: { conductor: true, vehiculo: true },
            orderBy: { fecha_apertura: 'asc' }
        });

        if (inspecciones.length === 0) return res.send('<h2>No hay registros en estas fechas.</h2>');

        let total = inspecciones.length;
        let aprobadas = 0, conDefectos = 0;
        let tablaEjecutiva = [], inspeccionesConDefectos = [];

        inspecciones.forEach(insp => {
            const datos = insp.datos_chequeo || {};
            const items = datos.chequeo_items || {};
            let fallasExtraidas = [];

            for (const key in items) {
                if (items[key] === 'MALO' && !key.startsWith('obs_')) {
                    fallasExtraidas.push({
                        nombre: key.replace(/^[a-z]+_/, '').replace(/_/g, ' ').toUpperCase(),
                        obs: items['obs_' + key] || 'Sin observación'
                    });
                }
            }

            let tieneFallas = fallasExtraidas.length > 0 || (datos.descripcion_defecto && datos.descripcion_defecto.trim() !== '');
            let estadoLegible = 'En Curso';

            if (insp.estado === 'Finalizada') {
                if (tieneFallas) {
                    conDefectos++;
                    estadoLegible = 'CON DEFECTOS';
                    inspeccionesConDefectos.push({
                        id: insp.id, fecha: new Date(insp.fecha_apertura).toLocaleDateString('es-CO'),
                        placa: insp.vehiculo_placa, conductor: insp.conductor?.nombre || 'Sin asignar',
                        descripcion_defecto: datos.descripcion_defecto, fallas: fallasExtraidas
                    });
                } else {
                    aprobadas++; estadoLegible = 'APROBADO';
                }
            }

            tablaEjecutiva.push({
                ticket: insp.id, fecha: new Date(insp.fecha_apertura).toLocaleDateString('es-CO'),
                placa: insp.vehiculo_placa, conductor: insp.conductor?.nombre || 'Sin asignar',
                km_salida: insp.kilometraje_salida, km_llegada: datos.kilometraje_final || '-',
                estado: estadoLegible
            });
        });

        let logoSrc = '';
        try {
            const logoPath = path.join(__dirname, 'public/images/logo.png');
            if (fs.existsSync(logoPath)) logoSrc = `data:image/png;base64,${fs.readFileSync(logoPath).toString('base64')}`;
        } catch (e) {}

        const templatePath = path.join(__dirname, 'views/pdf-maestro.ejs');
        const html = await ejs.renderFile(templatePath, {
            fechaInicio, fechaFin, placaSeleccionada: placa, total, aprobadas, conDefectos,
            tablaEjecutiva, inspeccionesConDefectos, logoSrc, fechaImpresion: new Date().toLocaleString('es-CO')
        });

        browser = await puppeteer.launch(PUPPETEER_LAUNCH_OPTIONS);
        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
        const pdfBytes = await page.pdf({ format: 'Letter', printBackground: true, margin: { top: '15px', bottom: '15px', right: '15px', left: '15px' } });
        await browser.close();
        browser = null;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="Resumen_Ejecutivo_${fechaInicio}_al_${fechaFin}.pdf"`);
        res.end(Buffer.from(pdfBytes));

    } catch (error) {
        if (browser) await browser.close().catch(() => {});
        console.error('Error Reporte Maestro:', error);
        res.status(500).send('Error generando el Reporte Maestro.');
    }
});

// DESCARGA MASIVA UNIFICADA (GET: Centro de exportación por Rango, Mes, Placa o IDs)
app.get('/admin/inspeccion/descarga-masiva', verificarRol(['admin']), async (req, res) => {
    await generarPdfUnificadoInspecciones(req, res, req.query);
});

// DESCARGA MASIVA UNIFICADA (POST: botón en un clic desde la tabla admin.ejs)
app.post('/admin/inspeccion/descarga-masiva', verificarRol(['admin']), async (req, res) => {
    await generarPdfUnificadoInspecciones(req, res, req.body);
});

// PDF Individual
app.get('/admin/inspeccion/pdf/:id', verificarRol(['admin']), async (req, res) => {
    let browser = null;
    try {
        const inspeccionId = parseInt(req.params.id);
        const insp = await prisma.inspeccion.findUnique({
            where: { id: inspeccionId },
            include: { conductor: true, vehiculo: true }
        });

        if (!insp || insp.eliminado) return res.status(404).send('La inspección no existe.');

        const { inspeccionFormateada, categorias } = construirDatosPdfInspeccion(insp, req.usuario);

        let logoSrc = '';
        try {
            const logoPath = path.join(__dirname, 'public/images/logo.png');
            if (fs.existsSync(logoPath)) logoSrc = `data:image/png;base64,${fs.readFileSync(logoPath).toString('base64')}`;
        } catch (e) {}

        const templatePath = path.join(__dirname, 'views/pdf-template.ejs');
        const html = await ejs.renderFile(templatePath, {
            inspeccion: inspeccionFormateada,
            categorias: categorias,
            logoSrc: logoSrc,
            fechaImpresion: new Date().toLocaleString('es-ES'),
            adminSolicitante: req.usuario.nombre,
            formatoCodigo: 'SST-F-01'
        });

        browser = await puppeteer.launch(PUPPETEER_LAUNCH_OPTIONS);
        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: 'load', timeout: 60000 });

        const pdfBytes = await page.pdf({ format: 'Letter', printBackground: true, margin: { top: '10px', right: '10px', bottom: '10px', left: '10px' } });
        await browser.close();
        browser = null;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="Inspeccion_${inspeccionFormateada.placa}_${inspeccionId}.pdf"`);
        res.end(Buffer.from(pdfBytes));

    } catch (error) {
        if (browser) await browser.close().catch(() => {});
        console.error('Error generando PDF:', error);
        res.status(500).send('Error al generar PDF.');
    }
});

/**
 * ============================================================================
 * 7. MÓDULO AUDITORÍA DE PATIO (CARRO 360, EQUIPOS, PDF, CORREO)
 * ============================================================================
 */
app.get('/admin/patio/nuevo', verificarRol(['admin']), async (req, res) => {
    try {
        const vehiculos = await prisma.vehiculo.findMany({ orderBy: { placa: 'asc' } });
        res.render('patio-nuevo', {
            title: 'Control de Patio 360',
            vehiculos,
            usuario: req.usuario || req.user || { nombre: 'Admin' }
        });
    } catch (error) {
        res.status(500).send('Error al cargar módulo de patio.');
    }
});

app.post('/admin/patio/guardar', verificarRol(['admin']), async (req, res) => {
    let browser = null;
    try {
        const { placa, tipo_movimiento, evidenciasJSON, firmaBase64 } = req.body;
        const adminId = req.usuario ? req.usuario.id : (req.user ? req.user.id : 1);
        const evidenciasObj = JSON.parse(evidenciasJSON);

        const nuevoRegistro = await prisma.inspeccionPatio.create({
            data: {
                vehiculo_placa: placa || 'SIN-PLACA',
                admin_id: adminId,
                tipo_movimiento: tipo_movimiento,
                evidencias: evidenciasObj,
                firma_admin: firmaBase64,
                correo_enviado: false
            },
            include: { admin: true }
        });

        const templatePath = path.join(__dirname, 'views/pdf-patio.ejs');
        const html = await ejs.renderFile(templatePath, {
            registro: nuevoRegistro,
            evidencias: evidenciasObj,
            datos: evidenciasObj,
            inspeccion: nuevoRegistro,
            fechaImpresion: new Date().toLocaleString('es-CO')
        });

        browser = await puppeteer.launch(PUPPETEER_LAUNCH_OPTIONS);
        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: 'load', timeout: 60000 });

        const pdfBytes = await page.pdf({ format: 'Letter', printBackground: true, margin: { top: '20px', right: '20px', bottom: '20px', left: '20px' } });
        await browser.close();
        browser = null;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="Auditoria_Patio_${placa}_${tipo_movimiento}.pdf"`);
        res.end(Buffer.from(pdfBytes));
    } catch (error) {
        if (browser) await browser.close().catch(() => {});
        console.error('Error al procesar auditoría:', error);
        res.status(500).send('Error al generar el registro de patio: ' + error.message);
    }
});

app.get('/admin/patio/historial', verificarRol(['admin']), async (req, res) => {
    try {
        const inspecciones = await prisma.inspeccionPatio.findMany({
            orderBy: { fecha_registro: 'desc' },
            include: { admin: true }
        });
        res.render('historial-patio', { title: 'Historial de Patio', inspecciones });
    } catch (error) {
        res.status(500).send('Error al cargar historial.');
    }
});

app.get('/admin/patio/pdf/:id', verificarRol(['admin']), async (req, res) => {
    try {
        const inspeccion = await prisma.inspeccionPatio.findUnique({
            where: { id: parseInt(req.params.id) },
            include: { admin: true }
        });

        if (!inspeccion) return res.status(404).send('Inspección no encontrada');

        const datos = typeof inspeccion.evidencias === 'string' ? JSON.parse(inspeccion.evidencias) : inspeccion.evidencias;

        res.render('pdf-patio', { title: `Inspección ${inspeccion.vehiculo_placa}`, inspeccion: inspeccion, registro: inspeccion, datos: datos, evidencias: datos, fechaImpresion: new Date().toLocaleString('es-CO') });
    } catch (error) {
        res.status(500).send('Error generando el documento.');
    }
});

/**
 * ============================================================================
 * 8. ENVÍO DE CORREO DIRECTO (CONFIGURADO CON TUS CREDENCIALES)
 * ============================================================================
 */
app.post('/admin/patio/enviar-correo/:id', verificarRol(['admin']), async (req, res) => {
    let browser = null;
    try {
        const id = parseInt(req.params.id);
        const correoCliente = req.body.correo;

        const inspeccion = await prisma.inspeccionPatio.findUnique({
            where: { id: id },
            include: { admin: true }
        });

        if (!inspeccion) return res.status(404).send('Inspección no encontrada');

        const datos = typeof inspeccion.evidencias === 'string'
            ? JSON.parse(inspeccion.evidencias)
            : inspeccion.evidencias;

        const templatePath = path.join(__dirname, 'views/pdf-patio.ejs');
        const html = await ejs.renderFile(templatePath, {
            registro: inspeccion,
            evidencias: datos,
            datos: datos,
            inspeccion: inspeccion,
            fechaImpresion: new Date().toLocaleString('es-CO')
        });

        browser = await puppeteer.launch(PUPPETEER_LAUNCH_OPTIONS);
        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
        const pdfBuffer = await page.pdf({ format: 'Letter', printBackground: true, margin: { top: '20px', right: '20px', bottom: '20px', left: '20px' } });
        await browser.close();
        browser = null;

        const transporter = nodemailer.createTransport({
            service: 'gmail',
            auth: {
                user: 'operaciones.omegagroupsas@gmail.com',
                pass: 'Rosalbamoreno27.'
            }
        });

        const protocolo = req.protocol;
        const host = req.get('host');
        const urlPdf = `${protocolo}://${host}/admin/patio/pdf/${id}`;

        const mailOptions = {
            from: '"OmegaGroup SST" <operaciones.omegagroupsas@gmail.com>',
            to: correoCliente,
            subject: `Reporte de Auditoría de Patio (Ticket #${id}) - OmegaGroup`,
            html: `
                <div style="font-family: Arial, sans-serif; color: #334155; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                    <div style="background-color: #0f172a; padding: 20px; text-align: center; border-bottom: 4px solid #e50914;">
                        <h2 style="color: white; margin: 0; letter-spacing: 1px;">OMEGAGROUP | Operaciones</h2>
                    </div>
                    <div style="padding: 30px;">
                        <h3 style="color: #0f172a; margin-top: 0;">Reporte Oficial de Auditoría</h3>
                        <p>Cordial saludo,</p>
                        <p>Se ha generado un nuevo registro de inspección de patio en nuestra plataforma de seguridad.</p>
                        <p>Puede visualizar, imprimir y descargar el documento PDF ingresando al siguiente enlace seguro:</p>
                        
                        <div style="text-align: center; margin: 35px 0;">
                            <a href="${urlPdf}" style="background-color: #e50914; color: white; padding: 14px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block; letter-spacing: 0.5px;">📄 Abrir Reporte PDF</a>
                        </div>
                        
                        <p style="font-size: 13px; color: #64748b;">Si el botón no funciona, copie y pegue esta dirección en su navegador web:</p>
                        <p style="font-size: 13px; word-break: break-all; background: #f8fafc; padding: 10px; border-radius: 4px; border: 1px solid #e2e8f0;">
                            <a href="${urlPdf}" style="color: #3b82f6; text-decoration: none;">${urlPdf}</a>
                        </p>
                        
                        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 25px 0;">
                        <p style="font-size: 11px; color: #94a3b8; text-align: center; margin: 0;">
                            Se ha adjuntado una copia física a este correo como respaldo. <br>
                            &copy; ${new Date().getFullYear()} OmegaGroup SAS.
                        </p>
                    </div>
                </div>
            `,
            attachments: [{
                filename: `Inspeccion_Patio_${id}.pdf`,
                content: pdfBuffer,
                contentType: 'application/pdf'
            }]
        };

        await transporter.sendMail(mailOptions);
        res.send(`<script>alert('¡Reporte enviado con éxito al correo: ${correoCliente}!'); window.location.href='/admin/patio/historial';</script>`);
    } catch (error) {
        if (browser) await browser.close().catch(() => {});
        console.error('Error enviando correo:', error);
        res.status(500).send('Hubo un error al enviar el correo. Verifique la consola del servidor para más detalles.');
    }
});

/**
 * ============================================================================
 * 9. MÓDULO SATELITAL GPS: MOTOR HÍBRIDO (TRIPS + POSITIONS BD) Y MANUAL
 * ============================================================================
 */

const TRACCAR_SERVERS = [
    {
        url: 'https://api.globalmonitorgps.com',
        token: 'RzBFAiEAtDXlCJ0WnZ_XAG5xqrA-8SeIlkWsmTFdsaTUk_-DCC8CIGxpnyl_suINh63nvf4xWosnaqanlFCfSfyujnp17SxjeyJpIjo5MTM3MzU3NTY1NzM5MDM1ODAzLCJ1IjoxLCJlIjoiMjAzMC0xMi0zMVQwNTowMDowMC4wMDArMDA6MDAifQ'
    },
    {
        url: 'https://api.labtesting.online',
        token: 'RzBFAiAOdolEs_8-rZav4COv-6DlDWRMRq96aEk4iUyAKGq-YgIhAIEWQPdMm8LyWRalOReQ-jFY_o1VY6CfTjyT7oe0j81JeyJpIjoxMzYyMjE2MzEyOTQ0ODU3MTYxLCJ1IjoxLCJlIjoiMjAzMC0xMi0zMVQwNTowMDowMC4wMDArMDA6MDAifQ'
    }
];

function limpiarPlaca(str) {
    return (str || '').toString().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// ============================================================================
// 9.0 GESTIÓN DE GRUPOS DE FLOTA (GRUPO ACACÍAS)
// ============================================================================
const RUTA_GRUPOS_JSON = path.join(__dirname, 'grupos_flota.json');

function obtenerGruposFlota() {
    try {
        if (fs.existsSync(RUTA_GRUPOS_JSON)) {
            const raw = fs.readFileSync(RUTA_GRUPOS_JSON, 'utf8');
            const data = JSON.parse(raw);
            if (!data.Acacias) data.Acacias = [];
            return data;
        }
    } catch (e) {
        console.error('Aviso leyendo grupos_flota.json:', e.message);
    }
    return { Acacias: [] };
}

app.post('/admin/auditoria-horas/guardar-grupo', verificarRol(['admin']), (req, res) => {
    try {
        const { grupo, placas } = req.body;
        if (!grupo || !Array.isArray(placas)) {
            return res.status(400).json({ success: false, error: 'Datos de grupo inválidos' });
        }
        const gruposActuales = obtenerGruposFlota();
        gruposActuales[grupo] = placas.map(p => limpiarPlaca(p)).filter(Boolean);
        fs.writeFileSync(RUTA_GRUPOS_JSON, JSON.stringify(gruposActuales, null, 2), 'utf8');
        res.json({ success: true, grupos: gruposActuales });
    } catch (error) {
        console.error('Error guardando grupo de flota:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Garantiza formato exacto HH:mm (24h) en hora de Colombia (UTC-5) para <input type="time">
function formatearHora24Colombia(fechaInput) {
    if (!fechaInput) return '';
    if (typeof fechaInput === 'string' && /^\d{1,2}:\d{2}/.test(fechaInput.trim())) {
        const partes = fechaInput.trim().split(':');
        return `${partes[0].padStart(2, '0')}:${partes[1].slice(0, 2)}`;
    }
    const d = new Date(fechaInput);
    if (isNaN(d.getTime())) return '';
    const colTime = new Date(d.getTime() - (5 * 3600000));
    const hh = String(colTime.getUTCHours()).padStart(2, '0');
    const mm = String(colTime.getUTCMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}

function formatearHora12Colombia(fechaInput) {
    const h24 = formatearHora24Colombia(fechaInput);
    if (!h24) return '--:--';
    let [hh, mm] = h24.split(':').map(Number);
    const ampm = hh >= 12 ? 'p. m.' : 'a. m.';
    hh = hh % 12 || 12;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} ${ampm}`;
}

function obtenerFechaColombiaYYYYMMDD(fechaInput) {
    const d = new Date(fechaInput);
    const colTime = new Date(d.getTime() - (5 * 3600000));
    return colTime.toISOString().split('T')[0];
}

// Fórmula Haversine de respaldo para medir distancia en metros entre coordenadas GPS
function distanciaHaversineMetros(lat1, lon1, lat2, lon2) {
    if (!lat1 || !lon1 || !lat2 || !lon2) return 0;
    const R = 6371000;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Calcula la diferencia de tiempo al cierre (Fin Planilla vs Fin GPS),
 * detecta si hubo cobro de más (Fin Planilla > Fin GPS) y estima el kilometraje extra.
 */
function calcularResumenPostPlanilla(fechaStr, finApp24, finGPS24, listaViajes = [], kmExtraManual = null) {
    let diffFinMin = 0;
    let tiempoExtraStr = '';
    let rangoExtra12h = '';
    let diffCobroExtraMin = 0;
    let tiempoCobroExtraStr = '';
    let kmExtra = (kmExtraManual !== null && kmExtraManual !== undefined && kmExtraManual !== '')
        ? parseFloat(kmExtraManual)
        : 0;

    if (finApp24 && finGPS24 && /^\d{1,2}:\d{2}/.test(finApp24) && /^\d{1,2}:\d{2}/.test(finGPS24)) {
        const [hApp, mApp] = finApp24.split(':').map(Number);
        const [hGps, mGps] = finGPS24.split(':').map(Number);
        const minApp = hApp * 60 + mApp;
        const minGps = hGps * 60 + mGps;

        // Caso 1: El GPS siguió en movimiento DESPUÉS de cerrada la planilla (Recorrido Extra)
        if (minGps > minApp) {
            diffFinMin = minGps - minApp;
            const hExtra = Math.floor(diffFinMin / 60);
            const mExtra = diffFinMin % 60;
            tiempoExtraStr = hExtra > 0 ? `${hExtra}h ${mExtra}m` : `${mExtra}m`;
            rangoExtra12h = `${formatearHora12Colombia(finApp24)} - ${formatearHora12Colombia(finGPS24)}`;

            if ((kmExtraManual === null || kmExtraManual === undefined || kmExtraManual === '') && Array.isArray(listaViajes) && listaViajes.length > 0) {
                const tsFinApp = new Date(`${fechaStr}T${finApp24}:00-05:00`).getTime();
                const tsFinGps = new Date(`${fechaStr}T${finGPS24}:59-05:00`).getTime();
                let metrosExtra = 0;

                listaViajes.forEach(viaje => {
                    const vStart = new Date(viaje.startTime).getTime();
                    const vEnd = new Date(viaje.endTime).getTime();
                    const dist = Number(viaje.distance || 0);

                    if (vEnd > tsFinApp && vStart <= tsFinGps && dist > 0) {
                        if (vStart >= tsFinApp) {
                            metrosExtra += dist;
                        } else if (vEnd > vStart) {
                            const fraccion = (Math.min(vEnd, tsFinGps) - tsFinApp) / (vEnd - vStart);
                            metrosExtra += dist * Math.max(0, Math.min(1, fraccion));
                        }
                    }
                });
                kmExtra = metrosExtra / 1000;
            }
        }
        // Caso 2: El conductor cerró la planilla DESPUÉS de que el GPS ya se había apagado (Cobro de más)
        else if (minApp - minGps > 20) {
            diffCobroExtraMin = minApp - minGps;
            const hCobro = Math.floor(diffCobroExtraMin / 60);
            const mCobro = diffCobroExtraMin % 60;
            tiempoCobroExtraStr = hCobro > 0 ? `${hCobro}h ${mCobro}m` : `${mCobro}m`;
        }
    }

    return {
        diffFinMin,
        tiempoExtraStr,
        rangoExtra12h,
        diffCobroExtraMin,
        tiempoCobroExtraStr,
        rangoClave: (finApp24 && finGPS24) ? `${finApp24}-${finGPS24}` : '',
        kmExtra: Math.max(0, kmExtra).toFixed(2)
    };
}

/**
 * Consulta directamente en Traccar (/api/positions) los kilómetros exactos recorridos
 * en el intervalo de tiempo entre Fin Planilla y Fin GPS.
 */
async function extraerKmIntervaloTraccar(serverUrl, token, deviceId, fechaYYYYMMDD, horaInicio24, horaFin24, viajesFallback = []) {
    const base = calcularResumenPostPlanilla(fechaYYYYMMDD, horaInicio24, horaFin24, viajesFallback, null);
    if (base.diffFinMin <= 0 || !deviceId) return '0.00';

    let kmDesdePositions = 0;
    try {
        const fromStr = encodeURIComponent(new Date(`${fechaYYYYMMDD}T${horaInicio24}:00-05:00`).toISOString());
        const toStr = encodeURIComponent(new Date(`${fechaYYYYMMDD}T${horaFin24}:59-05:00`).toISOString());
        const headers = { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' };

        const posRes = await fetchConTimeout(
            `${serverUrl}/api/positions?deviceId=${deviceId}&from=${fromStr}&to=${toStr}`,
            { headers },
            6500
        );

        if (posRes.ok) {
            const positions = await posRes.json();
            if (Array.isArray(positions) && positions.length >= 2) {
                const conTotalDist = positions.filter(p => p.attributes && typeof p.attributes.totalDistance === 'number' && p.attributes.totalDistance > 0);
                let metrosOdo = 0;
                if (conTotalDist.length >= 2) {
                    metrosOdo = conTotalDist[conTotalDist.length - 1].attributes.totalDistance - conTotalDist[0].attributes.totalDistance;
                }

                let metrosHaversine = 0;
                for (let i = 1; i < positions.length; i++) {
                    const p1 = positions[i - 1];
                    const p2 = positions[i];
                    const d = distanciaHaversineMetros(p1.latitude, p1.longitude, p2.latitude, p2.longitude);
                    if (d >= 5 && d < 50000) {
                        metrosHaversine += d;
                    }
                }

                const metrosFinales = metrosOdo > 0 ? metrosOdo : metrosHaversine;
                kmDesdePositions = metrosFinales / 1000;
            }
        }
    } catch (e) {
        console.log(`Aviso cálculo tramo extra (${fechaYYYYMMDD} ${horaInicio24}-${horaFin24}):`, e.message);
    }

    const kmFinal = Math.max(kmDesdePositions, parseFloat(base.kmExtra));
    return kmFinal.toFixed(2);
}

async function obtenerDispositivosTraccar() {
    for (const srv of TRACCAR_SERVERS) {
        try {
            const res = await fetchConTimeout(`${srv.url}/api/devices`, {
                headers: { 'Authorization': `Bearer ${srv.token}`, 'Accept': 'application/json' }
            }, 6000);
            if (res.ok) {
                const devices = await res.json();
                if (Array.isArray(devices) && devices.length > 0) {
                    return { devices, serverUrl: srv.url, token: srv.token };
                }
            }
        } catch (e) {
            console.log(`Aviso conexión ${srv.url}:`, e.message);
        }
    }
    return { devices: [], serverUrl: TRACCAR_SERVERS[0].url, token: TRACCAR_SERVERS[0].token };
}

/**
 * Función Híbrida: Extrae un día de Traccar combinando /api/reports/trips y /api/positions.
 * Filtra únicamente días donde hubo movimiento real (>= 50 metros o velocidad/ignición activa).
 */
async function extraerDiaCompletoTraccar(serverUrl, token, deviceId, fechaYYYYMMDD, omitirTrips = false) {
    const fromStr = encodeURIComponent(new Date(`${fechaYYYYMMDD}T00:00:00-05:00`).toISOString());
    const toStr = encodeURIComponent(new Date(`${fechaYYYYMMDD}T23:59:59-05:00`).toISOString());
    const headers = { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' };

    let inicioDate = null;
    let finDate = null;
    let distanciaMetros = 0;
    let duracionMs = 0;
    let totalEventos = 0;
    let listaTrips = [];

    // 1. Consultar /api/reports/trips (salvo cuando ya se consultó en el barrido semanal)
    if (!omitirTrips) {
        try {
            const tripsRes = await fetchConTimeout(
                `${serverUrl}/api/reports/trips?deviceId=${deviceId}&from=${fromStr}&to=${toStr}`,
                { headers },
                7000
            );
            if (tripsRes.ok) {
                const trips = await tripsRes.json();
                if (Array.isArray(trips) && trips.length > 0) {
                    listaTrips = trips;
                    inicioDate = new Date(trips[0].startTime);
                    finDate = new Date(trips[trips.length - 1].endTime);
                    distanciaMetros = trips.reduce((acc, t) => acc + Math.max(0, Number(t.distance || 0)), 0);
                    duracionMs = trips.reduce((acc, t) => acc + Math.max(0, Number(t.duration || 0)), 0);
                    totalEventos = trips.length;
                }
            }
        } catch (e) {}
    }

    // 2. Si no hubo trips válidos o la distancia es < 50m, rescatar desde /api/positions (BD cruda)
    const mismoMinuto = inicioDate && finDate && formatearHora24Colombia(inicioDate) === formatearHora24Colombia(finDate);
    if (!inicioDate || mismoMinuto || distanciaMetros < 50) {
        try {
            const posRes = await fetchConTimeout(
                `${serverUrl}/api/positions?deviceId=${deviceId}&from=${fromStr}&to=${toStr}`,
                { headers },
                8500
            );
            if (posRes.ok) {
                const positions = await posRes.json();
                if (Array.isArray(positions) && positions.length > 0) {
                    positions.sort((a, b) => new Date(a.fixTime || a.deviceTime || a.serverTime) - new Date(b.fixTime || b.deviceTime || b.serverTime));

                    const conOdo = positions.filter(p => p.attributes && typeof p.attributes.totalDistance === 'number' && p.attributes.totalDistance > 0);
                    let distOdo = 0;
                    if (conOdo.length >= 2) {
                        distOdo = conOdo[conOdo.length - 1].attributes.totalDistance - conOdo[0].attributes.totalDistance;
                    }

                    let metrosHaversine = 0;
                    for (let i = 1; i < positions.length; i++) {
                        const d = distanciaHaversineMetros(
                            positions[i - 1].latitude, positions[i - 1].longitude,
                            positions[i].latitude, positions[i].longitude
                        );
                        if (d >= 5 && d < 50000) metrosHaversine += d;
                    }

                    const distCalculada = Math.max(0, distOdo > 0 ? distOdo : metrosHaversine);
                    if (distCalculada > distanciaMetros) distanciaMetros = distCalculada;

                    const activos = positions.filter((p, idx) => {
                        const velActiva = (p.speed && p.speed > 0.5);
                        const ignActiva = p.attributes?.ignition === true || p.attributes?.motion === true;
                        let movioTramo = false;
                        if (idx > 0) {
                            const d = distanciaHaversineMetros(positions[idx - 1].latitude, positions[idx - 1].longitude, p.latitude, p.longitude);
                            movioTramo = (d >= 15 && d < 50000);
                        }
                        return velActiva || ignActiva || movioTramo;
                    });

                    if (activos.length > 0 || distanciaMetros >= 50) {
                        const listaUsar = activos.length > 0 ? activos : positions;
                        const pInicio = new Date(listaUsar[0].fixTime || listaUsar[0].deviceTime || listaUsar[0].serverTime);
                        const pFin = new Date(listaUsar[listaUsar.length - 1].fixTime || listaUsar[listaUsar.length - 1].deviceTime || listaUsar[listaUsar.length - 1].serverTime);

                        if (!inicioDate || pInicio < inicioDate) inicioDate = pInicio;
                        if (!finDate || pFin > finDate) finDate = pFin;

                        if (finDate > inicioDate) {
                            duracionMs = Math.max(duracionMs, finDate.getTime() - inicioDate.getTime());
                        }
                        totalEventos = Math.max(totalEventos, listaUsar.length);
                    }
                }
            }
        } catch (e) {}
    }

    if (!inicioDate || (distanciaMetros < 50 && totalEventos === 0)) return null;

    return {
        inicio: inicioDate,
        fin: finDate || inicioDate,
        distancia: Math.max(0, distanciaMetros),
        duracion: Math.max(0, duracionMs),
        totalViajes: totalEventos,
        viajes: listaTrips
    };
}

// 9.1 DASHBOARD PRINCIPAL DE AUDITORÍA GPS
app.get('/admin/auditoria-horas', verificarRol(['admin']), async (req, res) => {
    try {
        const mesActual = req.query.mes || new Date().toISOString().slice(0, 7);
        const placaSeleccionada = req.query.placa || 'TODOS';

        const vehiculosDB = await prisma.vehiculo.findMany({ orderBy: { placa: 'asc' } });
        const conductoresDB = await prisma.usuario.findMany({ where: { rol: 'conductor' }, orderBy: { nombre: 'asc' } });

        const { devices: traccarDevices, serverUrl, token } = await obtenerDispositivosTraccar();
        const gruposFlotaActual = obtenerGruposFlota();

        const mapaPlacas = new Map();
        vehiculosDB.forEach(v => mapaPlacas.set(limpiarPlaca(v.placa), v.placa.toUpperCase()));
        traccarDevices.forEach(d => {
            const limpia = limpiarPlaca(d.name);
            if (limpia && !mapaPlacas.has(limpia)) {
                mapaPlacas.set(limpia, d.name.toUpperCase());
            }
        });
        const listaPlacasUnificada = Array.from(mapaPlacas.values()).sort().map(p => ({ placa: p }));

        if (!req.query.placa && !req.query.mes) {
            return res.render('auditoria-horas', {
                title: 'Dashboard Auditoría GPS',
                registros: [],
                topConductoresMes: [],
                mesActual,
                placaSeleccionada,
                vehiculos: listaPlacasUnificada,
                conductores: conductoresDB,
                traccarDevices,
                gruposFlota: gruposFlotaActual,
                usuario: req.usuario
            });
        }

        const [yearStr, monthStr] = mesActual.split('-');
        const year = parseInt(yearStr);
        const month = parseInt(monthStr) - 1;
        const ultimoDiaNum = new Date(year, month + 1, 0).getDate();

        const startDateISO = new Date(`${mesActual}-01T00:00:00-05:00`);
        const endDateISO = new Date(`${mesActual}-${String(ultimoDiaNum).padStart(2, '0')}T23:59:59-05:00`);
        const ahora = new Date();
        const toDateConsulta = endDateISO > ahora ? ahora : endDateISO;

        const hoyColombiaStr = obtenerFechaColombiaYYYYMMDD(ahora);
        const todosLosDiasDelMes = [];
        for (let d = 1; d <= ultimoDiaNum; d++) {
            const fechaDia = `${mesActual}-${String(d).padStart(2, '0')}`;
            if (fechaDia <= hoyColombiaStr) {
                todosLosDiasDelMes.push(fechaDia);
            }
        }

        // 1. Obtener TODAS las inspecciones del mes en la Base de Datos
        const inspecciones = await prisma.inspeccion.findMany({
            where: { eliminado: false, fecha_apertura: { gte: startDateISO, lte: endDateISO } },
            include: { conductor: true },
            orderBy: { fecha_apertura: 'desc' }
        });

        let inspDataTodas = {};
        let inspData = {};
        let ultimoConductorPorPlaca = {};

        inspecciones.forEach(insp => {
            const clavePlaca = limpiarPlaca(insp.vehiculo_placa);
            const dateStr = obtenerFechaColombiaYYYYMMDD(insp.fecha_apertura);
            const nombreCond = (insp.datos_chequeo?.conductor_manual || insp.conductor?.nombre || '').trim();

            if (nombreCond && !ultimoConductorPorPlaca[clavePlaca]) {
                ultimoConductorPorPlaca[clavePlaca] = nombreCond;
            }

            if (!inspDataTodas[clavePlaca]) {
                inspDataTodas[clavePlaca] = { nombreOriginal: insp.vehiculo_placa.toUpperCase(), dias: {} };
            }
            const existenteGlobal = inspDataTodas[clavePlaca].dias[dateStr];
            if (!existenteGlobal || (!existenteGlobal.datos_chequeo?.inicio_gps && insp.datos_chequeo?.inicio_gps) || new Date(insp.fecha_apertura) < new Date(existenteGlobal.fecha_apertura)) {
                inspDataTodas[clavePlaca].dias[dateStr] = insp;
            }

            if (placaSeleccionada !== 'TODOS' && clavePlaca !== limpiarPlaca(placaSeleccionada)) return;
            if (!inspData[clavePlaca]) {
                inspData[clavePlaca] = { nombreOriginal: insp.vehiculo_placa.toUpperCase(), dias: {} };
            }
            inspData[clavePlaca].dias[dateStr] = inspDataTodas[clavePlaca].dias[dateStr];
        });

        // 2. Consultar viajes en Traccar (/api/reports/trips dividido en bloques semanales)
        let traccarDays = {};
        if (traccarDevices.length > 0) {
            const placaLimpiaSel = limpiarPlaca(placaSeleccionada);
            const placasConInspSet = new Set(Object.keys(inspDataTodas));

            let devicesToQuery = traccarDevices.filter(d => {
                const lp = limpiarPlaca(d.name);
                const lu = limpiarPlaca(d.uniqueId);
                const esSeleccionada = (placaSeleccionada !== 'TODOS') && (lp === placaLimpiaSel || lu === placaLimpiaSel || lp.includes(placaLimpiaSel));
                return esSeleccionada || (placaSeleccionada === 'TODOS' && placasConInspSet.has(lp));
            });

            if (devicesToQuery.length === 0 && placaSeleccionada === 'TODOS') {
                devicesToQuery = traccarDevices.slice(0, 15);
            } else {
                devicesToQuery = devicesToQuery.slice(0, 20);
            }

            if (devicesToQuery.length > 0) {
                const deviceIdsParam = devicesToQuery.map(d => `deviceId=${d.id}`).join('&');

                const rangosSemanales = [
                    { d1: 1, d2: 8 },
                    { d1: 9, d2: 16 },
                    { d1: 17, d2: 24 },
                    { d1: 25, d2: ultimoDiaNum }
                ];

                await Promise.all(rangosSemanales.map(async (rango) => {
                    const fInicio = new Date(`${mesActual}-${String(rango.d1).padStart(2, '0')}T00:00:00-05:00`);
                    const fFin = new Date(`${mesActual}-${String(rango.d2).padStart(2, '0')}T23:59:59-05:00`);
                    if (fInicio > toDateConsulta) return;
                    const fFinReal = fFin > toDateConsulta ? toDateConsulta : fFin;

                    const url = `${serverUrl}/api/reports/trips?${deviceIdsParam}&from=${encodeURIComponent(fInicio.toISOString())}&to=${encodeURIComponent(fFinReal.toISOString())}`;
                    try {
                        const resTrips = await fetchConTimeout(url, {
                            headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
                        }, 8500);
                        if (resTrips.ok) {
                            const trips = await resTrips.json();
                            trips.forEach(trip => {
                                const dev = traccarDevices.find(d => d.id === trip.deviceId);
                                const placaNombre = dev ? dev.name.toUpperCase() : placaSeleccionada.toUpperCase();
                                const clavePlaca = limpiarPlaca(placaNombre);

                                const tStart = new Date(trip.startTime);
                                const tEnd = new Date(trip.endTime);
                                const dateStr = obtenerFechaColombiaYYYYMMDD(tStart);
                                const distPositiva = Math.max(0, Number(trip.distance || 0));

                                if (!traccarDays[clavePlaca]) traccarDays[clavePlaca] = { nombreOriginal: placaNombre, dias: {} };

                                if (!traccarDays[clavePlaca].dias[dateStr]) {
                                    traccarDays[clavePlaca].dias[dateStr] = {
                                        inicio: tStart,
                                        fin: tEnd,
                                        distancia: distPositiva,
                                        duracion: Math.max(0, Number(trip.duration || 0)),
                                        deviceId: dev ? dev.id : '',
                                        viajes: [trip]
                                    };
                                } else {
                                    if (tStart < traccarDays[clavePlaca].dias[dateStr].inicio) traccarDays[clavePlaca].dias[dateStr].inicio = tStart;
                                    if (tEnd > traccarDays[clavePlaca].dias[dateStr].fin) traccarDays[clavePlaca].dias[dateStr].fin = tEnd;
                                    traccarDays[clavePlaca].dias[dateStr].distancia += distPositiva;
                                    traccarDays[clavePlaca].dias[dateStr].duracion += Math.max(0, Number(trip.duration || 0));
                                    traccarDays[clavePlaca].dias[dateStr].viajes.push(trip);
                                }
                            });
                        }
                    } catch (e) {}
                }));

                // 3. BARRIDO COMPLETO DEL MES EN BD CRUDA (/api/positions)
                if (placaSeleccionada !== 'TODOS') {
                    const devPrincipal = devicesToQuery.find(d => limpiarPlaca(d.name) === placaLimpiaSel || limpiarPlaca(d.name).includes(placaLimpiaSel)) || devicesToQuery[0];
                    if (devPrincipal) {
                        const clavePlaca = limpiarPlaca(placaSeleccionada);

                        const diasPorVerificar = todosLosDiasDelMes.filter(dateStr => {
                            const regTr = traccarDays[clavePlaca]?.dias?.[dateStr];
                            if (!regTr) return true;
                            const mismaHora = formatearHora24Colombia(regTr.inicio) === formatearHora24Colombia(regTr.fin);
                            return mismaHora || (regTr.distancia || 0) < 50;
                        });

                        const TAMANO_LOTE = 6;
                        for (let i = 0; i < diasPorVerificar.length; i += TAMANO_LOTE) {
                            const loteDias = diasPorVerificar.slice(i, i + TAMANO_LOTE);
                            await Promise.all(loteDias.map(async (dateStr) => {
                                const datosRescate = await extraerDiaCompletoTraccar(serverUrl, token, devPrincipal.id, dateStr, true);
                                if (datosRescate) {
                                    if (!traccarDays[clavePlaca]) {
                                        traccarDays[clavePlaca] = { nombreOriginal: devPrincipal.name.toUpperCase(), dias: {} };
                                    }
                                    traccarDays[clavePlaca].dias[dateStr] = {
                                        ...datosRescate,
                                        deviceId: devPrincipal.id
                                    };
                                }
                            }));
                        }
                    }
                }
            }
        }

        // 4. Cruzar datos (Base de Datos + Todos los días con movimiento en Traccar + Registros Manuales)
        let auditoria = [];
        let promesasGuardarCacheGps = [];
        const clavesPlacas = new Set([...Object.keys(traccarDays), ...Object.keys(inspData)]);

        clavesPlacas.forEach(clavePlaca => {
            if (placaSeleccionada !== 'TODOS' && clavePlaca !== limpiarPlaca(placaSeleccionada)) return;

            const infoTraccar = traccarDays[clavePlaca]?.dias || {};
            const infoApp = inspData[clavePlaca]?.dias || {};
            const placaMostrar = inspData[clavePlaca]?.nombreOriginal || traccarDays[clavePlaca]?.nombreOriginal || clavePlaca;

            const devAsociado = traccarDevices.find(d => limpiarPlaca(d.name) === clavePlaca || limpiarPlaca(d.name).includes(clavePlaca));

            const todosLosDias = new Set([...Object.keys(infoTraccar), ...Object.keys(infoApp)]);
            const diasOrdenados = Array.from(todosLosDias).sort((a, b) => b.localeCompare(a));

            diasOrdenados.forEach(dateStr => {
                const trData = infoTraccar[dateStr];
                const inData = infoApp[dateStr];
                const datosJSON = inData?.datos_chequeo || {};
                const sinAppManual = datosJSON.sin_app === true;

                let inicioApp24 = '';
                let finApp24 = '';
                if (inData && !sinAppManual) {
                    inicioApp24 = datosJSON.inicio_app_manual
                        ? formatearHora24Colombia(datosJSON.inicio_app_manual)
                        : formatearHora24Colombia(inData.fecha_apertura);

                    if (datosJSON.fin_app_manual) {
                        finApp24 = formatearHora24Colombia(datosJSON.fin_app_manual);
                    } else if (inData.fecha_cierre) {
                        finApp24 = formatearHora24Colombia(inData.fecha_cierre);
                    }
                }

                let inicioGPS24 = datosJSON.inicio_gps ? formatearHora24Colombia(datosJSON.inicio_gps) : '';
                let finGPS24 = datosJSON.fin_gps ? formatearHora24Colombia(datosJSON.fin_gps) : '';

                if (!inicioGPS24 && trData) inicioGPS24 = formatearHora24Colombia(trData.inicio);
                if (!finGPS24 && trData) finGPS24 = formatearHora24Colombia(trData.fin);

                let distNum = (datosJSON.distancia_gps !== undefined && datosJSON.distancia_gps !== '' && Number(datosJSON.distancia_gps) > 0)
                    ? parseFloat(datosJSON.distancia_gps)
                    : (trData ? Math.max(0, trData.distancia / 1000) : 0);
                let distKm = Math.max(0, distNum).toFixed(2);

                let horasMotorStr = datosJSON.horas_motor_gps || '0h 0m';
                if (inicioGPS24 && finGPS24) {
                    const [h1, m1] = inicioGPS24.split(':').map(Number);
                    const [h2, m2] = finGPS24.split(':').map(Number);
                    const diffM = (h2 * 60 + m2) - (h1 * 60 + m1);
                    if (diffM > 0) {
                        horasMotorStr = `${Math.floor(diffM / 60)}h ${diffM % 60}m`;
                    } else if (trData && trData.duracion > 0) {
                        const mins = Math.floor(trData.duracion / 60000);
                        horasMotorStr = `${Math.floor(mins / 60)}h ${mins % 60}m`;
                    }
                }

                const traccarDevIdFinal = datosJSON.traccar_device_id || (trData ? trData.deviceId : (devAsociado ? devAsociado.id : ''));

                if (inData && (!datosJSON.inicio_gps || !datosJSON.fin_gps) && inicioGPS24 && finGPS24) {
                    const nuevosDatos = {
                        ...datosJSON,
                        inicio_gps: inicioGPS24,
                        fin_gps: finGPS24,
                        distancia_gps: parseFloat(distKm),
                        horas_motor_gps: horasMotorStr,
                        traccar_device_id: traccarDevIdFinal
                    };
                    inData.datos_chequeo = nuevosDatos;
                    promesasGuardarCacheGps.push(
                        prisma.inspeccion.update({
                            where: { id: inData.id },
                            data: { datos_chequeo: nuevosDatos }
                        }).catch(() => {})
                    );
                }

                const rangoActual = (finApp24 && finGPS24) ? `${finApp24}-${finGPS24}` : '';
                const kmGuardadoValido = (datosJSON.km_extra_rango === rangoActual && datosJSON.km_extra_gps !== undefined)
                    ? datosJSON.km_extra_gps
                    : null;

                const infoPostPlanilla = calcularResumenPostPlanilla(
                    dateStr,
                    finApp24,
                    finGPS24,
                    trData?.viajes || [],
                    kmGuardadoValido
                );

                let diffMinutos = '-';
                let detalleDiffInicio = '';
                let estadoNumero = 5;
                let estadoTexto = 'INSPECCIÓN SIN GPS';

                if (inicioGPS24 && inicioApp24) {
                    const [hApp, mApp] = inicioApp24.split(':').map(Number);
                    const [hGps, mGps] = inicioGPS24.split(':').map(Number);
                    const deltaMin = (hGps * 60 + mGps) - (hApp * 60 + mApp);
                    const diffInicio = Math.round(Math.abs(deltaMin));
                    diffMinutos = diffInicio;

                    if (deltaMin > 0) detalleDiffInicio = `GPS inició +${diffInicio} min después`;
                    else if (deltaMin < 0) detalleDiffInicio = `GPS inició ${diffInicio} min antes`;
                    else detalleDiffInicio = 'Sincronizado (0 min)';

                    const maxDesfase = Math.max(diffInicio, infoPostPlanilla.diffFinMin);

                    if (maxDesfase > 30) {
                        estadoNumero = 3;
                        estadoTexto = infoPostPlanilla.diffFinMin > 30 ? 'EXCESO CIERRE' : 'CRÍTICO';
                    } else if (maxDesfase >= 20) {
                        estadoNumero = 2;
                        estadoTexto = 'REVISAR';
                    } else {
                        estadoNumero = 1;
                        estadoTexto = 'ÓPTIMO';
                    }
                } else if (inicioGPS24 && !inicioApp24) {
                    estadoNumero = 4;
                    estadoTexto = 'MOVIMIENTO SIN APP';
                    diffMinutos = 'Fuga Detectada';
                } else if (!inicioGPS24 && inicioApp24) {
                    estadoNumero = 5;
                    estadoTexto = 'INSPECCIÓN SIN GPS';
                    diffMinutos = 'Sin GPS';
                } else {
                    estadoNumero = 5;
                    estadoTexto = 'REGISTRO MANUAL';
                    diffMinutos = 'Pendiente Horas';
                }

                auditoria.push({
                    id: inData ? inData.id : 'nuevo',
                    fecha: dateStr,
                    placa: placaMostrar,
                    conductor: inData
                        ? (datosJSON.conductor_manual || inData.conductor.nombre)
                        : (ultimoConductorPorPlaca[clavePlaca] ? `${ultimoConductorPorPlaca[clavePlaca]} (Sin Planilla)` : 'N/A (Sin App)'),
                    inicioApp: inicioApp24,
                    finApp: finApp24,
                    inicioGPS: inicioGPS24,
                    finGPS: finGPS24,
                    distancia: distKm,
                    horasMotor: horasMotorStr,
                    diffMinutos,
                    detalleDiffInicio,
                    diffFinMin: infoPostPlanilla.diffFinMin,
                    tiempoExtraStr: infoPostPlanilla.tiempoExtraStr,
                    rangoExtra12h: infoPostPlanilla.rangoExtra12h,
                    diffCobroExtraMin: infoPostPlanilla.diffCobroExtraMin,
                    tiempoCobroExtraStr: infoPostPlanilla.tiempoCobroExtraStr,
                    kmExtra: infoPostPlanilla.kmExtra,
                    necesitaCalculoExactoPos: (infoPostPlanilla.diffFinMin > 0 && kmGuardadoValido === null && !!traccarDevIdFinal),
                    estadoNumero,
                    estadoTexto,
                    traccarDeviceId: traccarDevIdFinal
                });
            });
        });

        // 5. Calcular Top 5 de Conductores del Mes
        const rankingConductoresMap = {};
        Object.keys(inspDataTodas).forEach(clavePlaca => {
            const diasPlaca = inspDataTodas[clavePlaca].dias;
            Object.keys(diasPlaca).forEach(dateStr => {
                const inData = diasPlaca[dateStr];
                const datosJSON = inData?.datos_chequeo || {};
                if (datosJSON.sin_app === true) return;

                const nombreCond = (datosJSON.conductor_manual || inData?.conductor?.nombre || '').trim();
                if (!nombreCond || nombreCond === 'N/A (Sin App)') return;

                if (!rankingConductoresMap[nombreCond]) {
                    rankingConductoresMap[nombreCond] = {
                        conductor: nombreCond,
                        optimos: 0,
                        revisar: 0,
                        criticos: 0,
                        totalInspecciones: 0,
                        sumaDiffMin: 0,
                        conGps: 0
                    };
                }

                const statsCond = rankingConductoresMap[nombreCond];
                statsCond.totalInspecciones++;

                const inicioApp24 = datosJSON.inicio_app_manual
                    ? formatearHora24Colombia(datosJSON.inicio_app_manual)
                    : formatearHora24Colombia(inData.fecha_apertura);

                const trData = traccarDays[clavePlaca]?.dias?.[dateStr];
                const inicioGPS24 = datosJSON.inicio_gps
                    ? formatearHora24Colombia(datosJSON.inicio_gps)
                    : (trData ? formatearHora24Colombia(trData.inicio) : '');

                if (inicioApp24 && inicioGPS24) {
                    const [hApp, mApp] = inicioApp24.split(':').map(Number);
                    const [hGps, mGps] = inicioGPS24.split(':').map(Number);
                    const diffInicio = Math.round(Math.abs((hGps * 60 + mGps) - (hApp * 60 + mApp)));

                    statsCond.conGps++;
                    statsCond.sumaDiffMin += diffInicio;

                    if (diffInicio < 20) statsCond.optimos++;
                    else if (diffInicio <= 30) statsCond.revisar++;
                    else statsCond.criticos++;
                }
            });
        });

        if (promesasGuardarCacheGps.length > 0) {
            await Promise.all(promesasGuardarCacheGps);
        }

        const topConductoresMes = Object.values(rankingConductoresMap)
            .sort((a, b) => {
                if (b.optimos !== a.optimos) return b.optimos - a.optimos;
                if (b.revisar !== a.revisar) return b.revisar - a.revisar;
                const promA = a.conGps > 0 ? (a.sumaDiffMin / a.conGps) : 9999;
                const promB = b.conGps > 0 ? (b.sumaDiffMin / b.conGps) : 9999;
                return promA - promB;
            })
            .slice(0, 5)
            .map(c => ({
                conductor: c.conductor,
                optimos: c.optimos,
                revisar: c.revisar,
                criticos: c.criticos,
                totalInspecciones: c.totalInspecciones,
                promedioDiff: c.conGps > 0 ? Math.round(c.sumaDiffMin / c.conGps) : null
            }));

        // 6. Refinar con /api/positions el kilometraje exacto entre Fin Planilla y Fin GPS
        const filasPorRefinar = auditoria.filter(r => r.necesitaCalculoExactoPos).slice(0, 15);
        if (filasPorRefinar.length > 0) {
            await Promise.all(filasPorRefinar.map(async (reg) => {
                const clavePlaca = limpiarPlaca(reg.placa);
                const viajesDia = traccarDays[clavePlaca]?.dias?.[reg.fecha]?.viajes || [];
                const kmExacto = await extraerKmIntervaloTraccar(
                    serverUrl,
                    token,
                    reg.traccarDeviceId,
                    reg.fecha,
                    reg.finApp,
                    reg.finGPS,
                    viajesDia
                );
                reg.kmExtra = kmExacto;

                if (reg.id && reg.id !== 'nuevo') {
                    try {
                        const insp = await prisma.inspeccion.findUnique({ where: { id: parseInt(reg.id) } });
                        if (insp) {
                            let d = insp.datos_chequeo || {};
                            d.km_extra_gps = parseFloat(kmExacto);
                            d.km_extra_rango = `${reg.finApp}-${reg.finGPS}`;
                            await prisma.inspeccion.update({
                                where: { id: insp.id },
                                data: { datos_chequeo: d }
                            });
                        }
                    } catch (e) {}
                }
            }));
        }

        auditoria.sort((a, b) => b.fecha.localeCompare(a.fecha));

        res.render('auditoria-horas', {
            title: 'Dashboard Auditoría GPS',
            registros: auditoria,
            topConductoresMes,
            mesActual,
            placaSeleccionada,
            vehiculos: listaPlacasUnificada,
            conductores: conductoresDB,
            traccarDevices,
            gruposFlota: gruposFlotaActual,
            usuario: req.usuario
        });

    } catch (error) {
        console.error("Error en módulo estadístico:", error);
        res.status(500).send('Error generando análisis: ' + error.message);
    }
});


// 9.2 CREAR UN REGISTRO MANUAL (PARA VEHÍCULOS SIN GPS NI INSPECCIÓN)
app.post('/admin/auditoria-horas/crear-manual', verificarRol(['admin']), async (req, res) => {
    try {
        const { placa_select, placa_nueva, conductor_id, conductor_manual, fecha, inicio_app, fin_app, inicio_gps, fin_gps, distancia_gps } = req.body;
        const placaFinal = (placa_nueva && placa_nueva.trim() !== '' ? placa_nueva : placa_select).toUpperCase().trim();

        if (!placaFinal || !fecha) {
            return res.status(400).json({ success: false, error: 'La placa y la fecha son obligatorias.' });
        }

        await prisma.vehiculo.upsert({
            where: { placa: placaFinal },
            update: {},
            create: { placa: placaFinal, tipo: 'Otro', modelo: '2025' }
        });

        let idConductorFinal = conductor_id ? parseInt(conductor_id) : req.usuario.id;

        const horaApertura = inicio_app && inicio_app.trim() !== '' ? inicio_app : (inicio_gps || '06:00');
        const fechaAperturaObj = new Date(`${fecha}T${horaApertura}:00-05:00`);
        const fechaCierreObj = fin_app && fin_app.trim() !== '' ? new Date(`${fecha}T${fin_app}:00-05:00`) : fechaAperturaObj;

        await prisma.inspeccion.create({
            data: {
                vehiculo_placa: placaFinal,
                conductor_id: idConductorFinal,
                fecha_apertura: fechaAperturaObj,
                fecha_cierre: fechaCierreObj,
                estado: 'Finalizada',
                kilometraje_salida: 0,
                datos_chequeo: {
                    registro_manual: true,
                    sin_app: (!inicio_app || inicio_app.trim() === ''),
                    conductor_manual: conductor_manual || null,
                    inicio_app_manual: formatearHora24Colombia(inicio_app),
                    fin_app_manual: formatearHora24Colombia(fin_app),
                    inicio_gps: formatearHora24Colombia(inicio_gps),
                    fin_gps: formatearHora24Colombia(fin_gps),
                    distancia_gps: distancia_gps ? parseFloat(distancia_gps) : 0
                }
            }
        });

        res.json({ success: true });
    } catch (error) {
        console.error("Error creando registro manual:", error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// 9.3 GUARDAR EDICIÓN RÁPIDA DE HORAS (GPS Y APP) EN LA TABLA Y RECALCULAR KM EXTRA
app.post('/admin/auditoria-horas/actualizar-fila', verificarRol(['admin']), async (req, res) => {
    try {
        const { id, placa, fecha, deviceId, inicio_app, fin_app, inicio_gps, fin_gps, distancia_gps } = req.body;

        const finApp24 = formatearHora24Colombia(fin_app);
        const finGps24 = formatearHora24Colombia(fin_gps);

        let kmExtraCalculado = 0;
        let rangoExtra = `${finApp24}-${finGps24}`;

        if (finApp24 && finGps24 && deviceId) {
            const [hA, mA] = finApp24.split(':').map(Number);
            const [hG, mG] = finGps24.split(':').map(Number);
            if ((hG * 60 + mG) > (hA * 60 + mA)) {
                const { serverUrl, token } = await obtenerDispositivosTraccar();
                const kmStr = await extraerKmIntervaloTraccar(serverUrl, token, parseInt(deviceId), fecha, finApp24, finGps24, []);
                kmExtraCalculado = parseFloat(kmStr) || 0;
            }
        }

        if (id && id !== 'nuevo') {
            const insp = await prisma.inspeccion.findUnique({ where: { id: parseInt(id) } });
            if (!insp) return res.status(404).json({ success: false, error: 'Registro no encontrado' });

            let datos = insp.datos_chequeo || {};
            datos.inicio_gps = formatearHora24Colombia(inicio_gps);
            datos.fin_gps = finGps24;
            if (inicio_app !== undefined) {
                datos.inicio_app_manual = formatearHora24Colombia(inicio_app);
                datos.sin_app = (inicio_app.trim() === '');
            }
            if (fin_app !== undefined) datos.fin_app_manual = finApp24;
            if (distancia_gps !== undefined) datos.distancia_gps = parseFloat(distancia_gps) || 0;
            if (deviceId) datos.traccar_device_id = deviceId;

            datos.km_extra_gps = kmExtraCalculado;
            datos.km_extra_rango = rangoExtra;

            await prisma.inspeccion.update({
                where: { id: parseInt(id) },
                data: { datos_chequeo: datos }
            });
        } else {
            const placaFinal = placa.toUpperCase().trim();
            await prisma.vehiculo.upsert({
                where: { placa: placaFinal },
                update: {},
                create: { placa: placaFinal, tipo: 'Otro', modelo: '2025' }
            });

            const horaRef = inicio_app || inicio_gps || '06:00';
            const fechaObj = new Date(`${fecha}T${horaRef}:00-05:00`);

            await prisma.inspeccion.create({
                data: {
                    vehiculo_placa: placaFinal,
                    conductor_id: req.usuario.id,
                    fecha_apertura: fechaObj,
                    fecha_cierre: fechaObj,
                    estado: 'Finalizada',
                    kilometraje_salida: 0,
                    datos_chequeo: {
                        registro_manual: true,
                        sin_app: (!inicio_app || inicio_app.trim() === ''),
                        inicio_app_manual: formatearHora24Colombia(inicio_app),
                        fin_app_manual: finApp24,
                        inicio_gps: formatearHora24Colombia(inicio_gps),
                        fin_gps: finGps24,
                        distancia_gps: parseFloat(distancia_gps) || 0,
                        traccar_device_id: deviceId || '',
                        km_extra_gps: kmExtraCalculado,
                        km_extra_rango: rangoExtra
                    }
                }
            });
        }

        res.json({ success: true });
    } catch (error) {
        console.error("Error actualizando fila:", error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// 9.4 EXTRAER DATOS DE TRACCAR PARA UNA FILA ESPECÍFICA (INCLUYE KM ENTRE FIN PLANILLA Y FIN GPS)
app.post('/admin/auditoria-horas/sincronizar-fila', verificarRol(['admin']), async (req, res) => {
    try {
        const { id, placa, deviceId, fecha, fin_app } = req.body;
        const { serverUrl, token } = await obtenerDispositivosTraccar();

        const datosDia = await extraerDiaCompletoTraccar(serverUrl, token, parseInt(deviceId), fecha);

        if (!datosDia) {
            return res.json({ success: false, error: `El vehículo no registra viajes ni posiciones en la BD de Traccar el día ${fecha}.` });
        }

        const inicio_gps = formatearHora24Colombia(datosDia.inicio);
        const fin_gps = formatearHora24Colombia(datosDia.fin);
        const distTotalKm = (datosDia.distancia / 1000).toFixed(2);
        const durMins = Math.floor(datosDia.duracion / 60000);
        const horasMotor = `${Math.floor(durMins / 60)}h ${durMins % 60}m`;

        let insp = null;
        let finApp24 = formatearHora24Colombia(fin_app);

        if (id && id !== 'nuevo') {
            insp = await prisma.inspeccion.findUnique({ where: { id: parseInt(id) } });
            if (insp && !finApp24) {
                const dJson = insp.datos_chequeo || {};
                finApp24 = dJson.fin_app_manual
                    ? formatearHora24Colombia(dJson.fin_app_manual)
                    : (insp.fecha_cierre ? formatearHora24Colombia(insp.fecha_cierre) : '');
            }
        }

        const kmExtraStr = await extraerKmIntervaloTraccar(
            serverUrl,
            token,
            parseInt(deviceId),
            fecha,
            finApp24,
            fin_gps,
            datosDia.viajes || []
        );

        if (insp) {
            let datos = insp.datos_chequeo || {};
            datos.inicio_gps = inicio_gps;
            datos.fin_gps = fin_gps;
            datos.distancia_gps = parseFloat(distTotalKm);
            datos.horas_motor_gps = horasMotor;
            datos.traccar_device_id = deviceId;
            datos.km_extra_gps = parseFloat(kmExtraStr) || 0;
            datos.km_extra_rango = `${finApp24}-${fin_gps}`;

            await prisma.inspeccion.update({
                where: { id: insp.id },
                data: { datos_chequeo: datos }
            });
        }

        res.json({
            success: true,
            inicio_gps,
            fin_gps,
            distancia: distTotalKm,
            km_extra: kmExtraStr
        });
    } catch (error) {
        console.error("Error sincronizando fila con Traccar:", error);
        res.status(500).json({ success: false, error: error.message });
    }
});


// 9.4.1 EXTRAER TRAZABILIDAD GPS Y PARADAS (P) PARA EL MAPA DE RECORRIDO EXTRA (POST-PLANILLA)
app.get('/admin/auditoria-horas/mapa-tramo', verificarRol(['admin']), async (req, res) => {
    try {
        const { deviceId, placa, fecha, desde, hasta } = req.query;
        if (!fecha || !desde || !hasta) {
            return res.status(400).json({ success: false, error: 'Faltan parámetros de fecha u horario.' });
        }

        const { devices, serverUrl, token } = await obtenerDispositivosTraccar();
        let idDispositivo = deviceId ? parseInt(deviceId) : null;

        if (!idDispositivo && placa) {
            const devEncontrado = devices.find(d => limpiarPlaca(d.name) === limpiarPlaca(placa) || limpiarPlaca(d.name).includes(limpiarPlaca(placa)));
            if (devEncontrado) idDispositivo = devEncontrado.id;
        }

        if (!idDispositivo) {
            return res.json({ success: false, error: 'No se encontró la unidad en Traccar para generar el mapa.' });
        }

        const fromISO = new Date(`${fecha}T${desde}:00-05:00`).toISOString();
        const toISO = new Date(`${fecha}T${hasta}:59-05:00`).toISOString();
        const headers = { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' };

        const posUrl = `${serverUrl}/api/positions?deviceId=${idDispositivo}&from=${encodeURIComponent(fromISO)}&to=${encodeURIComponent(toISO)}`;
        const posRes = await fetchConTimeout(posUrl, { headers }, 10000);

        if (!posRes.ok) {
            throw new Error(`Traccar respondió HTTP ${posRes.status}`);
        }

        const positions = await posRes.json();
        if (!Array.isArray(positions) || positions.length === 0) {
            return res.json({
                success: false,
                error: `No hay coordenadas registradas entre ${formatearHora12Colombia(desde)} y ${formatearHora12Colombia(hasta)}.`
            });
        }

        positions.sort((a, b) => new Date(a.fixTime || a.deviceTime) - new Date(b.fixTime || b.deviceTime));
        const puntosValidos = positions.filter(p => p.latitude && p.longitude && (p.latitude !== 0 || p.longitude !== 0));

        if (puntosValidos.length === 0) {
            return res.json({ success: false, error: 'Las posiciones reportadas en ese horario no contienen coordenadas válidas.' });
        }

        let metrosOdo = 0;
        const conOdo = puntosValidos.filter(p => p.attributes && typeof p.attributes.totalDistance === 'number' && p.attributes.totalDistance > 0);
        if (conOdo.length >= 2) {
            metrosOdo = conOdo[conOdo.length - 1].attributes.totalDistance - conOdo[0].attributes.totalDistance;
        }

        let metrosHaversine = 0;
        const coordenadas = [];

        for (let i = 0; i < puntosValidos.length; i++) {
            const p = puntosValidos[i];
            if (i > 0) {
                const prev = puntosValidos[i - 1];
                const d = distanciaHaversineMetros(prev.latitude, prev.longitude, p.latitude, p.longitude);
                if (d >= 5 && d < 50000) metrosHaversine += d;
            }
            const velKmh = ((p.speed || 0) * 1.852).toFixed(1);
            coordenadas.push({
                lat: p.latitude,
                lng: p.longitude,
                hora: formatearHora12Colombia(p.fixTime || p.deviceTime),
                vel: velKmh,
                ign: p.attributes?.ignition
            });
        }

        const kmTramo = ((metrosOdo > 0 ? metrosOdo : metrosHaversine) / 1000).toFixed(2);

        const paradas = [];
        let inicioParada = null;
        let ultimoPuntoParada = null;

        for (let i = 0; i < puntosValidos.length; i++) {
            const p = puntosValidos[i];
            const vel = p.speed || 0;

            if (vel < 0.5) {
                if (!inicioParada) {
                    inicioParada = p;
                }
                ultimoPuntoParada = p;
            } else {
                if (inicioParada && ultimoPuntoParada) {
                    const durMs = new Date(ultimoPuntoParada.fixTime || ultimoPuntoParada.deviceTime) - new Date(inicioParada.fixTime || inicioParada.deviceTime);
                    const durMin = Math.round(durMs / 60000);
                    if (durMin >= 2) {
                        paradas.push({
                            lat: inicioParada.latitude,
                            lng: inicioParada.longitude,
                            desde: formatearHora12Colombia(inicioParada.fixTime || inicioParada.deviceTime),
                            hasta: formatearHora12Colombia(ultimoPuntoParada.fixTime || ultimoPuntoParada.deviceTime),
                            duracionMin: durMin
                        });
                    }
                }
                inicioParada = null;
                ultimoPuntoParada = null;
            }
        }

        if (inicioParada && ultimoPuntoParada) {
            const durMs = new Date(ultimoPuntoParada.fixTime || ultimoPuntoParada.deviceTime) - new Date(inicioParada.fixTime || inicioParada.deviceTime);
            const durMin = Math.round(durMs / 60000);
            if (durMin >= 2) {
                paradas.push({
                    lat: inicioParada.latitude,
                    lng: inicioParada.longitude,
                    desde: formatearHora12Colombia(inicioParada.fixTime || inicioParada.deviceTime),
                    hasta: formatearHora12Colombia(ultimoPuntoParada.fixTime || ultimoPuntoParada.deviceTime),
                    duracionMin: durMin
                });
            }
        }

        res.json({
            success: true,
            placa,
            fecha,
            rango12h: `${formatearHora12Colombia(desde)} - ${formatearHora12Colombia(hasta)}`,
            kmTramo,
            totalPuntos: coordenadas.length,
            coordenadas,
            paradas
        });

    } catch (error) {
        console.error('Error generando mapa de tramo extra:', error);
        res.status(500).json({ success: false, error: 'Error consultando coordenadas en Traccar: ' + error.message });
    }
});

// 9.5 RUTA LABORATORIO TRACCAR (TAMBIÉN CON MOTOR HÍBRIDO TRIPS + POSITIONS)
app.get('/test-traccar', verificarRol(['admin']), async (req, res) => {
    const placaSeleccionada = req.query.placa || '';
    const fechaFiltro = req.query.fecha || new Date().toISOString().split('T')[0];
    let devices = [];
    let errorConexion = null;
    let resultado = null;

    try {
        const conn = await obtenerDispositivosTraccar();
        devices = conn.devices;
        if (devices.length === 0) throw new Error('No se encontraron dispositivos o el servidor no respondió.');

        if (placaSeleccionada && fechaFiltro) {
            const dev = devices.find(d => limpiarPlaca(d.name) === limpiarPlaca(placaSeleccionada));
            if (dev) {
                const datosDia = await extraerDiaCompletoTraccar(conn.serverUrl, conn.token, dev.id, fechaFiltro);
                if (datosDia) {
                    resultado = {
                        encontrado: true,
                        placa: placaSeleccionada,
                        inicio: formatearHora12Colombia(datosDia.inicio),
                        fin: formatearHora12Colombia(datosDia.fin),
                        distancia: (datosDia.distancia / 1000).toFixed(2),
                        totalViajes: datosDia.totalViajes
                    };
                } else {
                    resultado = { encontrado: false, mensaje: `El vehículo ${placaSeleccionada} no registra viajes ni posiciones en la fecha ${fechaFiltro}.` };
                }
            }
        }
    } catch (err) {
        errorConexion = `No se pudo conectar con el servidor GPS: ${err.message}`;
    }

    res.render('test-traccar', { errorConexion, devices, placaSeleccionada, fechaFiltro, resultado });
});

// ============================================================================
// 9.6 MÓDULO DE PRUEBAS: LABORATORIO PLASPY (MULTICUENTA INTELIGENTE)
// ============================================================================

const CUENTAS_PLASPY = [
    { alias: 'oscarf07', user: 'oscarf07@hotmail.com', apiKey: '9aspvD6qw+S5Ba3o12S0BEkI04R8HlZBgcW5qPMDcVQ=' },
    { alias: 'jhonser28', user: 'jhonser28@hotmail.com', apiKey: '9GOpyysGrwWq8/qatFJ02bQoMRC6UyVv4/di0mzKZKs=' }
];

let cacheTokensPlaspy = {};
let cacheDispositivosPlaspy = { lista: [], expira: 0 };

async function obtenerTokenPlaspyUnico(cuenta) {
    const ahora = Date.now();
    if (cacheTokensPlaspy[cuenta.alias] && cacheTokensPlaspy[cuenta.alias].expira > ahora) {
        return cacheTokensPlaspy[cuenta.alias].token;
    }

    const authRes = await fetchConTimeout('https://api.plaspy.com/api/Auth/Token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ UserName: cuenta.user, ApiKey: cuenta.apiKey })
    }, 8000);

    const authText = await authRes.text();
    if (!authRes.ok || authText.includes('<!DOCTYPE html>')) {
        throw new Error(`Fallo de autenticación en Plaspy para ${cuenta.alias} (HTTP ${authRes.status})`);
    }

    const authData = JSON.parse(authText);
    const token = authData.token || authData.Token || authData.access_token || authData.ApiKey;
    if (!token) throw new Error(`Plaspy no entregó un token válido para ${cuenta.alias}.`);

    cacheTokensPlaspy[cuenta.alias] = { token, expira: ahora + (30 * 60 * 1000) };
    return token;
}

async function cargarDispositivosMulticuenta() {
    const ahora = Date.now();
    if (cacheDispositivosPlaspy.lista.length > 0 && cacheDispositivosPlaspy.expira > ahora) {
        return cacheDispositivosPlaspy.lista;
    }

    let listaUnificada = [];
    for (const cuenta of CUENTAS_PLASPY) {
        try {
            const token = await obtenerTokenPlaspyUnico(cuenta);
            const devRes = await fetchConTimeout('https://api.plaspy.com/api/devices', {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
            }, 8000);

            const devText = await devRes.text();
            if (devRes.ok && !devText.includes('<!DOCTYPE html>')) {
                const devData = JSON.parse(devText);
                const rawDevices = Array.isArray(devData) ? devData : (devData.devices || devData.Devices || devData.data || []);
                rawDevices.forEach(d => {
                    const rawId = String(d.id || d.Id || '').trim();
                    if (rawId) {
                        listaUnificada.push({
                            id: rawId,
                            name: String(d.name || d.Name || rawId).trim(),
                            cuentaAlias: cuenta.alias
                        });
                    }
                });
            }
        } catch (err) {
            console.error(`Error cargando cuenta ${cuenta.alias}:`, err.message);
        }
    }

    if (listaUnificada.length > 0) {
        listaUnificada.sort((a, b) => a.name.localeCompare(b.name));
        cacheDispositivosPlaspy = { lista: listaUnificada, expira: ahora + (30 * 60 * 1000) };
    }
    return listaUnificada;
}

function formatearHoraPlaspyLab(dateTimeStr) {
    if (!dateTimeStr) return '--:--';
    const match = String(dateTimeStr).match(/T(\d{2}):(\d{2})/);
    if (match) {
        let hh = parseInt(match[1], 10);
        const mm = match[2];
        const ampm = hh >= 12 ? 'p. m.' : 'a. m.';
        hh = hh % 12 || 12;
        return `${String(hh).padStart(2, '0')}:${mm} ${ampm}`;
    }
    return '--:--';
}

app.get('/test-plaspy', verificarRol(['admin']), async (req, res) => {
    let fecha_viaje = req.query.fecha_viaje || new Date().toISOString().split('T')[0];
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(fecha_viaje)) {
        const [dd, mm, yyyy] = fecha_viaje.split('/');
        fecha_viaje = `${yyyy}-${mm}-${dd}`;
    }

    const dispositivo_id = String(req.query.dispositivo_id || '').trim();

    let devices = [];
    let errorConexion = null;
    let resumenActividad = null;

    try {
        devices = await cargarDispositivosMulticuenta();
        if (devices.length === 0) throw new Error('No se pudieron cargar unidades de ninguna cuenta.');

        if (dispositivo_id && fecha_viaje) {
            const devInfo = devices.find(d => d.id === dispositivo_id);
            if (!devInfo) throw new Error('El dispositivo seleccionado no existe en las cuentas conectadas.');

            const cuentaPropietaria = CUENTAS_PLASPY.find(c => c.alias === devInfo.cuentaAlias);
            const token = await obtenerTokenPlaspyUnico(cuentaPropietaria);

            const payload = { from: `${fecha_viaje}T00:00:00`, to: `${fecha_viaje}T23:59:59` };
            const urlLoc = `https://api.plaspy.com/api/devices/${encodeURIComponent(dispositivo_id)}/locations`;

            const locRes = await fetchConTimeout(urlLoc, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    'Accept': 'application/json'
                },
                body: JSON.stringify(payload)
            }, 15000);

            const locText = await locRes.text();

            if (!locRes.ok || locText.includes('<!DOCTYPE html>')) {
                let msgServer = `HTTP ${locRes.status}`;
                try {
                    const errJson = JSON.parse(locText);
                    msgServer += `: ${errJson.error || errJson.message || 'Petición rechazada'}`;
                } catch (_) { }
                throw new Error(`Error al consultar ubicaciones en Plaspy (${msgServer})`);
            }

            const locData = JSON.parse(locText);
            if (locData.success === false) throw new Error(locData.error || locData.message);

            const puntos = Array.isArray(locData) ? locData : (locData.locations || locData.data || []);

            if (puntos.length > 0) {
                puntos.sort((a, b) => new Date(a.dateTime || a.DateTime) - new Date(b.dateTime || b.DateTime));

                const puntosActivos = puntos.filter(p => (p.speed || p.Speed || 0) > 0 || (Array.isArray(p.inputs) && p.inputs[0] === true));
                const listaRef = puntosActivos.length > 0 ? puntosActivos : puntos;

                const pInicio = listaRef[0].dateTime || listaRef[0].DateTime;
                const pFin = listaRef[listaRef.length - 1].dateTime || listaRef[listaRef.length - 1].DateTime;

                const velocidades = puntosActivos.map(p => Number(p.speed || p.Speed || 0));
                const velMax = velocidades.length > 0 ? Math.max(...velocidades).toFixed(1) : '0.0';
                const velProm = velocidades.length > 0 ? (velocidades.reduce((a, b) => a + b, 0) / velocidades.length).toFixed(1) : '0.0';

                const odometros = puntos.map(p => Number(p.milleage ?? p.mileage ?? 0)).filter(m => m > 0);
                let kmRecorridos = 0;
                if (odometros.length >= 2) {
                    kmRecorridos = Math.max(...odometros) - Math.min(...odometros);
                }

                resumenActividad = {
                    placa: `${devInfo.name} (${devInfo.cuentaAlias})`,
                    fecha: fecha_viaje,
                    kilometraje: Math.max(0, kmRecorridos).toFixed(2),
                    velMaxima: velMax,
                    velPromedio: velProm,
                    primerMovimiento: formatearHoraPlaspyLab(pInicio),
                    ultimoMovimiento: formatearHoraPlaspyLab(pFin),
                    totalRegistros: puntos.length
                };
            } else {
                resumenActividad = {
                    placa: `${devInfo.name} (${devInfo.cuentaAlias})`,
                    fecha: fecha_viaje,
                    kilometraje: '0.00',
                    velMaxima: '0.0',
                    velPromedio: '0.0',
                    primerMovimiento: 'Sin actividad ese día',
                    ultimoMovimiento: 'Sin actividad ese día',
                    totalRegistros: 0
                };
            }
        }
    } catch (err) {
        errorConexion = `Aviso de conexión Plaspy: ${err.message}`;
    }

    res.render('test-plaspy', {
        errorConexion,
        devices,
        dispositivo_id,
        fecha_viaje,
        resumenActividad
    });
});

/**
 * ============================================================================
 * 10. INICIO DEL SERVIDOR
 * ============================================================================
 */
app.listen(PORT, () => {
    console.log(`🚀 Servidor OmegaGroup corriendo en puerto ${PORT}`);
});