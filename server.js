const express = require('express');
const sql = require('mssql');
const cors = require('cors');

// Inicialización de la aplicación
const app = express();
app.use(cors());
app.use(express.json());

// Exposición de la carpeta pública donde residen los archivos HTML
app.use(express.static('public'));

// Configuración de la conexión a SQL Server
const dbConfig = {
    user: 'sa', // Tu usuario de SQL Server
    password: '1604', // Tu contraseña de SQL Server
    server: 'localhost', 
    database: 'CentralMensajeriaTesco',
    options: {
        encrypt: false,
        trustServerCertificate: true
    }
};
app.post('/api/login', async (req, res) => {
    const { identificador, password, rol } = req.body;
    
    try {
        let pool = await sql.connect(dbConfig);
        
        // Si el rol es administrador, se valida directamente (Simulación básica para el proyecto)
        if (rol === 'admin' && identificador === 'admin' && password === 'admin123') {
            return res.json({ 
                success: true, 
                message: 'Acceso autorizado como Administrador.',
                redirect: 'administrador.html' 
            });
        }

        // Validación para usuarios afiliados consultando la base de datos
        const result = await pool.request()
            .input('telefono', sql.VarChar, identificador)
            .input('password', sql.VarChar, password)
            .query(`
                SELECT u.id_persona, t.id_telefono, t.estado_conexion 
                FROM Usuario u
                INNER JOIN Telefono t ON u.id_persona = t.id_usuario
                WHERE t.id_telefono = @telefono AND u.contrasena = @password
            `);

        if (result.recordset.length > 0) {
            const usuarioFisico = result.recordset[0];
            
            // Actualizar estado de conexión a 1 (Conectado) al iniciar sesión
            await pool.request()
                .input('telefono', sql.VarChar, identificador)
                .query('UPDATE Telefono SET estado_conexion = 1 WHERE id_telefono = @telefono');

            res.json({ 
                success: true, 
                message: 'Acceso autorizado por la central.',
                redirect: 'usuario.html' 
            });
        } else {
            res.status(401).json({ 
                success: false, 
                message: 'Las credenciales ingresadas no son válidas o la línea está inactiva.' 
            });
        }
    } catch (error) {
        console.error('Error en login:', error);
        res.status(500).json({ success: false, error: 'Error interno del servidor de telefonía.' });
    }
});
// Actualizar Estado de Conexión
app.post('/api/estado', async (req, res) => {
    const { telefono, estado } = req.body;
    try {
        let pool = await sql.connect(dbConfig);
        await pool.request()
            .input('tel', sql.VarChar, telefono)
            .input('est', sql.Bit, estado)
            .query('UPDATE Telefono SET estado_conexion = @est WHERE id_telefono = @tel');
        res.json({ success: true });
    } catch (error) { res.status(500).json({ success: false }); }
});

// Procesar Recarga de Saldo
app.post('/api/recarga', async (req, res) => {
    const { telefono, monto } = req.body;
    try {
        let pool = await sql.connect(dbConfig);
        const trans = new sql.Transaction(pool);
        await trans.begin();
        
        try {
            // Actualizar saldo
            await trans.request()
                .input('tel', sql.VarChar, telefono)
                .input('monto', sql.Decimal(10,2), monto)
                .query('UPDATE Telefono SET saldo = saldo + @monto WHERE id_telefono = @tel');
                
            // Registrar en historial
            await trans.request()
                .input('tel', sql.VarChar, telefono)
                .input('monto', sql.Decimal(10,2), monto)
                .query(`INSERT INTO Historial_Uso (tipo_evento, fecha, hora, monto_operacion, id_telefono) 
                        VALUES ('Recarga de Saldo', GETDATE(), CONVERT(TIME, GETDATE()), @monto, @tel)`);
            
            // Obtener el saldo actualizado para mandarlo a la pantalla
            const result = await trans.request()
                .input('tel', sql.VarChar, telefono)
                .query('SELECT saldo FROM Telefono WHERE id_telefono = @tel');
                
            await trans.commit();
            res.json({ success: true, nuevoSaldo: result.recordset[0].saldo });
        } catch (err) {
            await trans.rollback();
            throw err;
        }
    } catch (error) { res.status(500).json({ success: false }); }
});

// Procesar Envío de Mensajes
app.post('/api/mensaje', async (req, res) => {
    const { remitente, destinatario, contenido } = req.body;
    
    try {
        let pool = await sql.connect(dbConfig);
        const trans = new sql.Transaction(pool);
        await trans.begin();
        
        try {
            // 1. Identificar la tarifa aplicable según el reloj interno del servidor
            const resultTarifa = await trans.request().query(`
                DECLARE @HoraActual TIME = CAST(GETDATE() AS TIME);
DECLARE @DiaActual VARCHAR(20) = 
    CASE DATEPART(weekday, GETDATE())
        WHEN 1 THEN 'Domingo'
        WHEN 2 THEN 'Lunes'
        WHEN 3 THEN 'Martes'
        WHEN 4 THEN 'Miércoles'
        WHEN 5 THEN 'Jueves'
        WHEN 6 THEN 'Viernes'
        WHEN 7 THEN 'Sábado'
    END;

SELECT costo_por_mensaje
FROM Tarifa_Mensaje
WHERE dia_semana = @DiaActual
  AND (
      -- Horario diurno normal
      (hora_inicio < hora_fin AND @HoraActual BETWEEN hora_inicio AND hora_fin)
      OR
      -- Horario nocturno (cruza la medianoche)
      (hora_inicio > hora_fin AND (@HoraActual >= hora_inicio OR @HoraActual <= hora_fin))
  );
            `);

            if (resultTarifa.recordset.length === 0) {
                throw new Error('Fuera de horario de servicio o tarifa no configurada para este momento.');
            }

            const costoAplicado = resultTarifa.recordset[0].costo_por_mensaje;
            const infoTarifa = resultTarifa.recordset[0].dia_semana;

            // 2. Ejecutar el cobro validando que existan fondos suficientes y extrayendo el saldo final
            const cobro = await trans.request()
                .input('rem', sql.VarChar, remitente)
                .input('costo', sql.Decimal(10,2), costoAplicado)
                .query(`UPDATE Telefono 
                        SET saldo = saldo - @costo 
                        OUTPUT INSERTED.saldo 
                        WHERE id_telefono = @rem AND saldo >= @costo`);

            if (cobro.recordset.length === 0) {
                throw new Error('Fondos insuficientes para procesar la comunicación bajo la tarifa actual.');
            }
            
            const saldoRestante = cobro.recordset[0].saldo;

            // 3. Evaluar la topología de la red para aplicar desvíos si el destinatario lo requiere
            const checkDestino = await trans.request()
                .input('dest', sql.VarChar, destinatario)
                .query('SELECT id_desvio_destino FROM Telefono WHERE id_telefono = @dest AND estado_conexion = 1');
            
            if (checkDestino.recordset.length === 0) {
                throw new Error('El número destinatario no existe o se encuentra suspendido en la central.');
            }

            let destinatarioFinal = destinatario;
            let notaDesvio = '';
            
            if (checkDestino.recordset[0].id_desvio_destino) {
                destinatarioFinal = checkDestino.recordset[0].id_desvio_destino;
                notaDesvio = '(Redirigido)';
            }

            // 4. Inserción del registro en la bitácora central de mensajes
   await trans.request()
                .input('cont', sql.Text, contenido)
                .input('costo', sql.Decimal(5, 2), costoAplicado)
                .input('rem', sql.VarChar, remitente)
                .input('destFinal', sql.VarChar, destinatarioFinal)
                .query(`
                    INSERT INTO Mensaje (contenido, fecha_envio, hora_envio, costo_aplicado, id_remitente, id_destinatario) 
                    VALUES (@cont, GETDATE(), CONVERT(TIME, GETDATE()), @costo, @rem, @destFinal);

                    INSERT INTO Historial_Uso (tipo_evento, fecha, hora, monto_operacion, id_telefono)
                    VALUES ('Envío de Mensaje', GETDATE(), CONVERT(TIME, GETDATE()), @costo, @rem);
                `);
              
    await trans.commit();
            
    
            // 5. Retorno del paquete de datos hacia la interfaz visual incluyendo el saldo actualizado
            res.json({ 
                success: true, 
                message: `Entregado al terminal ${destinatarioFinal} ${notaDesvio}. Costo: $${costoAplicado.toFixed(2)} MXN (Tarifa: ${costoAplicado})`,
                nuevoSaldo: saldoRestante 
            });

        } catch (err) {
            await trans.rollback();
            res.status(400).json({ success: false, message: err.message });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: 'Fallo estructural al conectar con el servidor central.' });
    }
});

// Configurar Desvíos de Red
app.post('/api/desvio', async (req, res) => {
    const { telefono, desvio } = req.body;
    try {
        let pool = await sql.connect(dbConfig);
        await pool.request()
            .input('tel', sql.VarChar, telefono)
            .input('des', sql.VarChar, desvio)
            .query('UPDATE Telefono SET id_desvio_destino = @des WHERE id_telefono = @tel');
        res.json({ success: true });
    } catch (error) { res.status(500).json({ success: false }); }
});

app.post('/api/registro', async (req, res) => {
    // Asegúrate de extraer id_telefono_2 desde el body (como se configuró en el HTML anterior)
    const { nombre, apellidos, direccion, password, id_telefono, id_telefono_2, datos_bancarios, saldo, metodo_alta } = req.body;
    
    try {
        let pool = await sql.connect(dbConfig);
        const trans = new sql.Transaction(pool);
        await trans.begin();
        
        try {
            // 1. Inserción de la línea principal con todos los datos personales
            await trans.request()
                .input('tel1', sql.VarChar, id_telefono)
                .input('nom', sql.VarChar, nombre)
                .input('ape', sql.VarChar, apellidos)
                .input('dir', sql.VarChar, direccion)
                .input('pass', sql.VarChar, password)
                .input('banco', sql.VarChar, datos_bancarios)
                .input('saldo', sql.Decimal(10,2), saldo)
                .input('metodo', sql.VarChar, metodo_alta)
                .query(`INSERT INTO Telefono (id_telefono, nombre, apellidos, direccion, password_hash, datos_bancarios, saldo, metodo_alta) 
                        VALUES (@tel1, @nom, @ape, @dir, @pass, @banco, @saldo, @metodo)`);

            // 2. Si el usuario ingresó un segundo número, se inserta como una nueva fila duplicando su perfil
            if (id_telefono_2 && id_telefono_2.trim() !== '') {
                await trans.request()
                    .input('tel2', sql.VarChar, id_telefono_2)
                    .input('nom', sql.VarChar, nombre)
                    .input('ape', sql.VarChar, apellidos)
                    .input('dir', sql.VarChar, direccion)
                    .input('pass', sql.VarChar, password)
                    .input('banco', sql.VarChar, datos_bancarios)
                    .input('saldo', sql.Decimal(10,2), saldo)
                    .input('metodo', sql.VarChar, metodo_alta)
                    .query(`INSERT INTO Telefono (id_telefono, nombre, apellidos, direccion, password_hash, datos_bancarios, saldo, metodo_alta) 
                            VALUES (@tel2, @nom, @ape, @dir, @pass, @banco, @saldo, @metodo)`);
            }

            await trans.commit();
            res.json({ success: true, message: 'Alta exitosa. Las líneas proporcionadas ya se encuentran activas en la red.' });
        } catch (err) {
            await trans.rollback();
            throw err;
        }
    } catch (error) {
        res.status(500).json({ success: false, message: 'Fallo crítico al insertar los datos en el servidor.' });
    }
});
// Obtener datos iniciales del panel de usuario
app.get('/api/usuario/:telefono', async (req, res) => {
    const telefono = req.params.telefono;
    try {
        let pool = await sql.connect(dbConfig);
        
        // Consultar estado y saldo
        const datosTel = await pool.request()
            .input('tel', sql.VarChar, telefono)
            .query('SELECT saldo, estado_conexion FROM Telefono WHERE id_telefono = @tel');
            
        // Consultar bandeja de entrada
        const mensajes = await pool.request()
            .input('tel', sql.VarChar, telefono)
            .query(`
                SELECT id_remitente, contenido, 
                       CONVERT(varchar, fecha_envio, 103) as fecha, 
                       CONVERT(varchar, hora_envio, 108) as hora 
                FROM Mensaje WHERE id_destinatario = @tel 
                ORDER BY fecha_envio DESC, hora_envio DESC
            `);
            
        if (datosTel.recordset.length > 0) {
            res.json({
                success: true,
                telefono: datosTel.recordset[0],
                mensajes: mensajes.recordset
            });
        } else {
            res.status(404).json({ success: false, message: 'Terminal no localizado.' });
        }
    } catch (error) {
        res.status(500).json({ success: false, error: 'Error al extraer la información de la red.' });
    }
});

// Obtener métricas y registros para la consola de administración
app.get('/api/admin/dashboard', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        
        const totalSms = await pool.request().query('SELECT COUNT(*) as total FROM Mensaje');
        const recaudacion = await pool.request().query('SELECT ISNULL(SUM(costo_aplicado), 0) as total FROM Mensaje');
        const alertas = await pool.request().query("SELECT COUNT(*) as total FROM Historial_Uso WHERE tipo_evento LIKE '%Error%' OR tipo_evento LIKE '%Intento%'");
        const logs = await pool.request().query(`
            SELECT id_registro, id_telefono, tipo_evento, 
                   CONVERT(varchar, fecha, 103) as fecha, 
                   CONVERT(varchar, hora, 108) as hora, 
                   monto_operacion 
            FROM Historial_Uso ORDER BY id_registro DESC
        `);

        res.json({
            success: true,
            kpis: {
                sms: totalSms.recordset[0].total,
                recaudacion: recaudacion.recordset[0].total,
                alertas: alertas.recordset[0].total
            },
            logs: logs.recordset
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Fallo al procesar las estadísticas generales.' });
    }
});
// Nuevo endpoint para filtrar y buscar en el historial general
app.get('/api/admin/logs', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        let { busqueda, filtro } = req.query;
        
        // Se cruzan las tablas para poder filtrar por el estado actual de la línea (conectado/desconectado)
        let queryStr = `
            SELECT h.id_registro, h.id_telefono,u.nombre, h.tipo_evento, 
                   CONVERT(varchar, h.fecha, 23) as fecha, 
                   CONVERT(varchar, h.hora, 8) as hora, 
                   h.monto_operacion,
                   t.estado_conexion
            FROM Historial_Uso h
            LEFT JOIN Telefono t ON h.id_telefono = t.id_telefono
            JOIN Usuario u ON u.id_persona= t.id_usuario
            WHERE 1=1
        `;
        
        let request = pool.request();

        // Se evalúa si el administrador ingresó texto en el buscador
        if (busqueda) {
            queryStr += ` AND (h.id_telefono LIKE @busqueda OR CAST(h.id_registro AS VARCHAR) LIKE @busqueda)`;
            request.input('busqueda', sql.VarChar, `%${busqueda}%`);
        }
        
        // Se evalúa si el administrador seleccionó una categoría específica
        if (filtro && filtro !== 'Todos') {
            if (filtro === 'Conectados') {
                queryStr += ` AND t.estado_conexion = 1`;
            } else if (filtro === 'Desconectados') {
                queryStr += ` AND t.estado_conexion = 0`;
            } else {
                queryStr += ` AND h.tipo_evento LIKE @filtro`;
                request.input('filtro', sql.VarChar, `%${filtro}%`);
            }
        }
        
        queryStr += ` ORDER BY h.id_registro DESC`;

        const result = await request.query(queryStr);
        res.json({ success: true, logs: result.recordset });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error estructural al filtrar la bitácora.' });
    }
});
// Endpoint para poblar el combobox de mensajería con la estructura relacional
app.get('/api/usuario/:id/lineas', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        
        const result = await pool.request()
            .input('telActual', sql.VarChar, req.params.id)
            .query(`SELECT id_telefono 
                    FROM Telefono 
                    WHERE id_usuario = (SELECT id_usuario FROM Telefono WHERE id_telefono = @telActual)
                    AND estado_conexion = 1`);

        const lineas = result.recordset.map(fila => fila.id_telefono);
        res.json({ success: true, lineas });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Fallo al rastrear los terminales asociados al perfil.' });
    }
});
// CRUD: USUARIOS (TITULARES)
app.get('/api/admin/usuarios', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        const result = await pool.request().query('SELECT id_persona, nombre, apellidos, direccion, metodo_alta, datos_bancarios FROM Usuario');
        res.json({ success: true, data: result.recordset });
    } catch (error) { res.status(500).json({ success: false, message: 'Fallo al extraer usuarios.' }); }
});

app.post('/api/admin/usuarios', async (req, res) => {
    const { nombre, apellidos, direccion, metodo_alta, datos_bancarios, contrasena } = req.body;
    try {
        let pool = await sql.connect(dbConfig);
        await pool.request()
            .input('nom', sql.VarChar, nombre).input('ape', sql.VarChar, apellidos)
            .input('dir', sql.VarChar, direccion).input('met', sql.VarChar, metodo_alta)
            .input('ban', sql.VarChar, datos_bancarios).input('pass', sql.VarChar, contrasena)
            .query(`INSERT INTO Usuario (nombre, apellidos, direccion, metodo_alta, datos_bancarios, contrasena) 
                    VALUES (@nom, @ape, @dir, @met, @ban, @pass)`);
        res.json({ success: true, message: 'Usuario registrado.' });
    } catch (error) { res.status(500).json({ success: false, message: 'Error de inserción.' }); }
});

app.put('/api/admin/usuarios/:id', async (req, res) => {
    const { nombre, apellidos, direccion } = req.body;
    try {
        let pool = await sql.connect(dbConfig);
        await pool.request()
            .input('id', sql.Int, req.params.id)
            .input('nom', sql.VarChar, nombre).input('ape', sql.VarChar, apellidos).input('dir', sql.VarChar, direccion)
            .query('UPDATE Usuario SET nombre=@nom, apellidos=@ape, direccion=@dir WHERE id_persona=@id');
        res.json({ success: true, message: 'Usuario actualizado.' });
    } catch (error) { res.status(500).json({ success: false, message: 'Error de actualización.' }); }
});

app.delete('/api/admin/usuarios/:id', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        await pool.request().input('id', sql.Int, req.params.id).query('DELETE FROM Usuario WHERE id_persona=@id');
        res.json({ success: true, message: 'Usuario eliminado.' });
    } catch (error) { res.status(500).json({ success: false, message: 'Error: Posible dependencia activa (Teléfonos ligados).' }); }
});

// CRUD: TELÉFONOS (CON CRUCE RELACIONAL)
app.get('/api/admin/telefonos', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        // Se unen las tablas para mostrar el nombre del propietario
        const result = await pool.request().query(`
            SELECT t.id_telefono, t.saldo, t.estado_conexion, t.id_usuario, t.id_desvio_destino,
                   u.nombre + ' ' + u.apellidos AS titular
            FROM Telefono t
            INNER JOIN Usuario u ON t.id_usuario = u.id_persona
        `);
        res.json({ success: true, data: result.recordset });
    } catch (error) { res.status(500).json({ success: false, message: 'Fallo al extraer terminales.' }); }
});

app.put('/api/admin/telefonos/:id', async (req, res) => {
    const { saldo, estado_conexion, id_desvio_destino } = req.body;
    try {
        let pool = await sql.connect(dbConfig);
        await pool.request()
            .input('id', sql.VarChar, req.params.id)
            .input('saldo', sql.Decimal(10,2), saldo)
            .input('estado', sql.Bit, estado_conexion)
            .input('desvio', sql.VarChar, id_desvio_destino || null)
            .query('UPDATE Telefono SET saldo=@saldo, estado_conexion=@estado, id_desvio_destino=@desvio WHERE id_telefono=@id');
        res.json({ success: true, message: 'Línea telefónica actualizada.' });
    } catch (error) { res.status(500).json({ success: false, message: 'Error de actualización en red.' }); }
});

app.delete('/api/admin/telefonos/:id', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        const trans = new sql.Transaction(pool);
        await trans.begin();
        
        try {
            const idLinea = req.params.id;

            // 1. Desvincular esta línea si alguna otra la está usando como desvío
            await trans.request()
                .input('id', sql.VarChar, idLinea)
                .query('UPDATE Telefono SET id_desvio_destino = NULL WHERE id_desvio_destino = @id');

            // 2. Eliminar todo el historial de uso asociado a la terminal
            await trans.request()
                .input('id', sql.VarChar, idLinea)
                .query('DELETE FROM Historial_Uso WHERE id_telefono = @id');

            // 3. Eliminar los mensajes donde la línea sea remitente o destinatario
            await trans.request()
                .input('id', sql.VarChar, idLinea)
                .query('DELETE FROM Mensaje WHERE id_remitente = @id OR id_destinatario = @id');

            // 4. Finalmente, ejecutar la baja del teléfono de la red
            await trans.request()
                .input('id', sql.VarChar, idLinea)
                .query('DELETE FROM Telefono WHERE id_telefono = @id');

            await trans.commit();
            res.json({ success: true, message: 'Línea desconectada y rastro operativo eliminado de la red.' });
        } catch (err) {
            await trans.rollback();
            throw err;
        }
    } catch (error) { 
        res.status(500).json({ success: false, message: 'Conflicto estructural al intentar limpiar las dependencias de la terminal.' }); 
    }
});

// CRUD: TARIFA_MENSAJE
app.get('/api/admin/tarifas', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        // Asumiendo campos estándar basados en la estructura lógica de telecomunicaciones
        const result = await pool.request().query('SELECT * FROM Tarifa_Mensaje');
        res.json({ success: true, data: result.recordset });
    } catch (error) { res.status(500).json({ success: false, message: 'Fallo al consultar tarifas.' }); }
});

app.post('/api/admin/telefonos', async (req, res) => {
    const { id_telefono, id_usuario, saldo, estado_conexion, id_desvio_destino } = req.body;
    try {
        let pool = await sql.connect(dbConfig);
        await pool.request()
            .input('tel', sql.VarChar, id_telefono)
            .input('idUsu', sql.Int, id_usuario)
            .input('saldo', sql.Decimal(10,2), saldo)
            .input('estado', sql.Bit, estado_conexion)
            .input('desvio', sql.VarChar, id_desvio_destino || null)
            .query(`INSERT INTO Telefono (id_telefono, id_usuario, saldo, estado_conexion, id_desvio_destino) 
                    VALUES (@tel, @idUsu, @saldo, @estado, @desvio)`);
        res.json({ success: true, message: 'Nueva terminal incorporada exitosamente a la red.' });
    } catch (error) { 
        res.status(500).json({ success: false, message: 'Rechazo del servidor: Es probable que la línea ya exista o el titular sea inválido.' }); 
    }
});

// ==========================================
// CRUD COMPLETO: TARIFA_MENSAJE (Basado en Horarios)
// ==========================================

app.get('/api/admin/tarifas', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        // Se utiliza CONVERT para asegurar que la hora llegue limpia al frontend en formato HH:mm
        const result = await pool.request().query(`
            SELECT id_tarifa, 
                   dia_semana, 
                   CONVERT(varchar(5), hora_inicio, 108) as hora_inicio, 
                   CONVERT(varchar(5), hora_fin, 108) as hora_fin, 
                   costo_por_mensaje 
            FROM Tarifa_Mensaje
        `);
        res.json({ success: true, data: result.recordset });
    } catch (error) { res.status(500).json({ success: false, message: 'Fallo al consultar el catálogo de tarifas por horario.' }); }
});

app.post('/api/admin/tarifas', async (req, res) => {
    const { dia_semana, hora_inicio, hora_fin, costo_por_mensaje } = req.body;
    try {
        let pool = await sql.connect(dbConfig);
        await pool.request()
            .input('dia', sql.VarChar, dia_semana)
            // Se utiliza sql.VarChar para que SQL Server asuma la conversión automática a TIME
            .input('inicio', sql.VarChar, hora_inicio)
            .input('fin', sql.VarChar, hora_fin)
            .input('costo', sql.Decimal(5,2), costo_por_mensaje)
            .query('INSERT INTO Tarifa_Mensaje (dia_semana, hora_inicio, hora_fin, costo_por_mensaje) VALUES (@dia, @inicio, @fin, @costo)');
        res.json({ success: true, message: 'Nuevo esquema de cobro horario registrado en el sistema.' });
    } catch (error) { 
        console.error(error); // Agregado temporalmente para ver el error exacto en consola si vuelve a fallar
        res.status(500).json({ success: false, message: 'Error al intentar dar de alta la tarifa.' }); 
    }
});

app.put('/api/admin/tarifas/:id', async (req, res) => {
    const { dia_semana, hora_inicio, hora_fin, costo_por_mensaje } = req.body;
    try {
        let pool = await sql.connect(dbConfig);
        await pool.request()
            .input('id', sql.Int, req.params.id)
            .input('dia', sql.VarChar, dia_semana)
            // Se aplica la misma solución preventiva para la modificación
            .input('inicio', sql.VarChar, hora_inicio)
            .input('fin', sql.VarChar, hora_fin)
            .input('costo', sql.Decimal(5,2), costo_por_mensaje)
            .query('UPDATE Tarifa_Mensaje SET dia_semana = @dia, hora_inicio = @inicio, hora_fin = @fin, costo_por_mensaje = @costo WHERE id_tarifa = @id');
        res.json({ success: true, message: 'Rango de tarifa actualizado correctamente.' });
    } catch (error) { 
        res.status(500).json({ success: false, message: 'Fallo al aplicar la modificación económica.' }); 
    }
});

app.delete('/api/admin/tarifas/:id', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        await pool.request()
            .input('id', sql.Int, req.params.id)
            .query('DELETE FROM Tarifa_Mensaje WHERE id_tarifa = @id');
        res.json({ success: true, message: 'Tarifa removida del catálogo central.' });
    } catch (error) { 
        res.status(500).json({ success: false, message: 'Imposible eliminar la tarifa seleccionada.' }); 
    }
});

app.get('/api/admin/estadisticas', async (req, res) => {
    try {
        let pool = await sql.connect(dbConfig);
        // Ajusta las sumas y conteos según el nombre exacto de tus columnas
        const result = await pool.request().query(`
            SELECT 
                COUNT(*) as total_eventos,
                SUM(CASE WHEN tipo_evento = 'Envío de Mensaje' THEN 1 ELSE 0 END) as total_mensajes,
                ISNULL(SUM(monto_operacion), 0) as total_recaudado
            FROM Historial_Uso
        `);
        res.json({ success: true, stats: result.recordset[0] });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al calcular estadísticas' });
    }
});

// Exportar la aplicación para el entorno de pruebas automatizadas
module.exports = app;

// Iniciar el servidor únicamente si el archivo no está siendo importado por Jest
if (require.main === module) {
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => {
        console.log(`Servidor de la Central de Mensajería corriendo y en escucha sobre el puerto ${PORT}`);
    });
}