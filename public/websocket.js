// Section J - real-time layer. Rooms:
//   admin_room       - admin dashboard: new bookings, chat, job status changes
//   calendar:<date>  - anyone viewing that date's availability
//   chat:<customerId> - that customer's chat thread (admin + the customer)
//   staff:<staffId>   - a delivery staff member's own job feed
//   user:<userId>     - personal notifications
//
// Section 6: "Real-time layer degrades gracefully to polling if connection
// drops" - Socket.IO's client does this automatically (polling fallback +
// auto-reconnect), so no extra work needed here beyond enabling it.
const { Server } = require('socket.io');
const { verifyAccessToken } = require('./utils/auth');

function initWebsocket(httpServer) {
  // Mirror server.js's CORS_ORIGIN handling so the socket layer isn't left
  // wide open ('*') while the HTTP API is properly restricted.
  const corsOrigin = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim())
    : '*';
  const io = new Server(httpServer, {
    cors: { origin: corsOrigin },
  });

  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error('Authentication required'));
      socket.user = verifyAccessToken(token);
      next();
    } catch (err) {
      next(new Error('Invalid or expired token'));
    }
  });

  io.on('connection', (socket) => {
    const { role, sub, linked_staff_id, linked_customer_id } = socket.user;

    socket.join(`user:${sub}`);
    if (role === 'admin') socket.join('admin_room');
    if (role === 'delivery_staff' && linked_staff_id) socket.join(`staff:${linked_staff_id}`);
    if (role === 'customer' && linked_customer_id) socket.join(`chat:${linked_customer_id}`);

    // Client explicitly subscribes to a calendar date it's currently viewing.
    socket.on('watch_calendar', (date) => {
      socket.join(`calendar:${date}`);
    });
    socket.on('unwatch_calendar', (date) => {
      socket.leave(`calendar:${date}`);
    });

    // Admin joining a specific customer's chat thread view.
    socket.on('watch_chat', (customerId) => {
      if (role === 'admin') socket.join(`chat:${customerId}`);
    });
  });

  return io;
}

module.exports = { initWebsocket };
