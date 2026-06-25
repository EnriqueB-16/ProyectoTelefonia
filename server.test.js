const request = require('supertest');
const app = require('./server'); 
const sql = require('mssql'); // Importación necesaria para gestionar el cierre de la BD

describe('Evaluación del Ecosistema de la Central de Mensajería', () => {
    
    // Al finalizar todas las pruebas, forzamos el cierre del túnel de la base de datos
    afterAll(async () => {
        await sql.close();
    });

    // --- PRUEBAS DEL MÓDULO DE SEGURIDAD ---
    it('Debería rechazar el acceso si las credenciales son incorrectas', async () => {
        const respuesta = await request(app)
            .post('/api/login')
            .send({
                identificador: '0000000000',
                password: 'clave_falsa',
                rol: 'usuario'
            });
        
        expect(respuesta.statusCode).toBe(401);
        expect(respuesta.body.success).toBe(false);
    });

    it('Debería permitir el acceso al Administrador con credenciales de sistema', async () => {
        const respuesta = await request(app)
            .post('/api/login')
            .send({
                identificador: 'admin',
                password: 'admin123',
                rol: 'admin'
            });
        
        expect(respuesta.statusCode).toBe(200);
        expect(respuesta.body.success).toBe(true);
        expect(respuesta.body.redirect).toBe('administrador.html');
    });

    // --- PRUEBAS DEL MÓDULO DE MENSAJERÍA E INTEGRIDAD ---
    it('Debería rechazar el envío de mensajes hacia terminales inexistentes en la red', async () => {
        const respuesta = await request(app)
            .post('/api/mensaje')
            .send({
                remitente: '5512345678',
                destinatario: '0000000000', // Destino falso que no existe en BD
                contenido: 'Prueba de validación de enrutamiento'
            });
        
        expect(respuesta.statusCode).toBe(400);
        expect(respuesta.body.success).toBe(false);
        expect(respuesta.body.message).toMatch(/no existe en la red/);
    });

});