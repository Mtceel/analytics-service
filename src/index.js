// Analytics Service - Microservice for business analytics
import express from 'express';
import { Pool } from 'pg';
import Redis from 'ioredis';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';

const app = express();
const PORT = process.env.PORT || 3006;

// Database connection
const db = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres:postgres123@postgres.platform-services.svc.cluster.local:5432/saas_platform',
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

// Redis connection
const redis = new Redis(process.env.REDIS_URL || 'redis://redis.platform-services.svc.cluster.local:6379', {
  retryStrategy: (times) => Math.min(times * 50, 2000),
});

// Middleware
app.use(helmet());
app.use(compression());
app.use(cors());
app.use(express.json());

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
});
app.use('/api/', limiter);

// Health check
app.get('/health', async (req, res) => {
  try {
    await db.query('SELECT 1');
    await redis.ping();
    
    res.json({ 
      status: 'healthy', 
      service: 'analytics-service',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      connections: {
        database: 'connected',
        redis: 'connected'
      }
    });
  } catch (error) {
    res.status(503).json({ 
      status: 'unhealthy', 
      service: 'analytics-service',
      error: error.message 
    });
  }
});

// ==================== ANALYTICS API ====================

// GET /api/analytics/dashboard/:tenant_id - Dashboard overview
app.get('/api/analytics/dashboard/:tenant_id', async (req, res) => {
  try {
    const { tenant_id } = req.params;
    const { period = '30d' } = req.query;

    const cacheKey = `analytics:dashboard:${tenant_id}:${period}`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      return res.json(JSON.parse(cached));
    }

    // Calculate date range
    let dateFilter = '';
    if (period === '7d') dateFilter = "AND created_at >= NOW() - INTERVAL '7 days'";
    else if (period === '30d') dateFilter = "AND created_at >= NOW() - INTERVAL '30 days'";
    else if (period === '90d') dateFilter = "AND created_at >= NOW() - INTERVAL '90 days'";

    // Total revenue
    const revenueResult = await db.query(
      `SELECT SUM(total) as total_revenue, COUNT(*) as total_orders, AVG(total) as avg_order_value
       FROM orders WHERE tenant_id = $1 ${dateFilter}`,
      [tenant_id]
    );

    // Products count
    const productsResult = await db.query(
      `SELECT COUNT(*) as total_products FROM products WHERE tenant_id = $1`,
      [tenant_id]
    );

    // Customers count
    const customersResult = await db.query(
      `SELECT COUNT(*) as total_customers FROM customers WHERE tenant_id = $1`,
      [tenant_id]
    );

    // Order status breakdown
    const statusResult = await db.query(
      `SELECT status, COUNT(*) as count FROM orders WHERE tenant_id = $1 ${dateFilter} GROUP BY status`,
      [tenant_id]
    );

    const dashboard = {
      revenue: {
        total: parseFloat(revenueResult.rows[0].total_revenue || 0),
        orders: parseInt(revenueResult.rows[0].total_orders || 0),
        average: parseFloat(revenueResult.rows[0].avg_order_value || 0)
      },
      products: parseInt(productsResult.rows[0].total_products || 0),
      customers: parseInt(customersResult.rows[0].total_customers || 0),
      ordersByStatus: statusResult.rows.reduce((acc, row) => {
        acc[row.status] = parseInt(row.count);
        return acc;
      }, {})
    };

    await redis.setex(cacheKey, 300, JSON.stringify(dashboard));
    res.json(dashboard);
  } catch (error) {
    console.error('Error fetching dashboard analytics:', error);
    res.status(500).json({ error: 'Failed to fetch analytics' });
  }
});

// GET /api/analytics/revenue/:tenant_id - Revenue over time
app.get('/api/analytics/revenue/:tenant_id', async (req, res) => {
  try {
    const { tenant_id } = req.params;
    const { period = '30d', interval = 'day' } = req.query;

    const cacheKey = `analytics:revenue:${tenant_id}:${period}:${interval}`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      return res.json(JSON.parse(cached));
    }

    let dateFilter = '';
    let dateFormat = '';

    if (interval === 'day') {
      dateFormat = "DATE_TRUNC('day', created_at)";
    } else if (interval === 'week') {
      dateFormat = "DATE_TRUNC('week', created_at)";
    } else if (interval === 'month') {
      dateFormat = "DATE_TRUNC('month', created_at)";
    }

    if (period === '7d') dateFilter = "AND created_at >= NOW() - INTERVAL '7 days'";
    else if (period === '30d') dateFilter = "AND created_at >= NOW() - INTERVAL '30 days'";
    else if (period === '90d') dateFilter = "AND created_at >= NOW() - INTERVAL '90 days'";
    else if (period === '1y') dateFilter = "AND created_at >= NOW() - INTERVAL '1 year'";

    const result = await db.query(
      `SELECT 
        ${dateFormat} as date,
        SUM(total) as revenue,
        COUNT(*) as orders
       FROM orders 
       WHERE tenant_id = $1 ${dateFilter}
       GROUP BY ${dateFormat}
       ORDER BY date ASC`,
      [tenant_id]
    );

    const response = {
      period,
      interval,
      data: result.rows.map(row => ({
        date: row.date,
        revenue: parseFloat(row.revenue),
        orders: parseInt(row.orders)
      }))
    };

    await redis.setex(cacheKey, 300, JSON.stringify(response));
    res.json(response);
  } catch (error) {
    console.error('Error fetching revenue analytics:', error);
    res.status(500).json({ error: 'Failed to fetch revenue analytics' });
  }
});

// GET /api/analytics/products/:tenant_id - Top products
app.get('/api/analytics/products/:tenant_id', async (req, res) => {
  try {
    const { tenant_id } = req.params;
    const { limit = 10 } = req.query;

    const cacheKey = `analytics:products:${tenant_id}:${limit}`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      return res.json(JSON.parse(cached));
    }

    // This requires orders to have product details in items JSONB
    const result = await db.query(
      `SELECT 
        p.id,
        p.title,
        p.price,
        COUNT(o.id) as order_count,
        SUM((item->>'quantity')::int) as units_sold,
        SUM((item->>'quantity')::int * p.price) as revenue
       FROM products p
       JOIN orders o ON o.tenant_id = p.tenant_id
       CROSS JOIN LATERAL jsonb_array_elements(o.items) as item
       WHERE p.tenant_id = $1 
       AND item->>'product_id' = p.id::text
       GROUP BY p.id, p.title, p.price
       ORDER BY revenue DESC
       LIMIT $2`,
      [tenant_id, parseInt(limit)]
    );

    const response = {
      topProducts: result.rows.map(row => ({
        id: row.id,
        title: row.title,
        price: parseFloat(row.price),
        orderCount: parseInt(row.order_count),
        unitsSold: parseInt(row.units_sold),
        revenue: parseFloat(row.revenue)
      }))
    };

    await redis.setex(cacheKey, 600, JSON.stringify(response));
    res.json(response);
  } catch (error) {
    console.error('Error fetching product analytics:', error);
    res.status(500).json({ error: 'Failed to fetch product analytics' });
  }
});

// GET /api/analytics/customers/:tenant_id - Customer insights
app.get('/api/analytics/customers/:tenant_id', async (req, res) => {
  try {
    const { tenant_id } = req.params;

    const cacheKey = `analytics:customers:${tenant_id}`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      return res.json(JSON.parse(cached));
    }

    // New vs returning customers
    const customerTypeResult = await db.query(
      `SELECT 
        COUNT(DISTINCT customer_email) as total_customers,
        SUM(CASE WHEN order_count = 1 THEN 1 ELSE 0 END) as new_customers,
        SUM(CASE WHEN order_count > 1 THEN 1 ELSE 0 END) as returning_customers
       FROM (
         SELECT customer_email, COUNT(*) as order_count
         FROM orders
         WHERE tenant_id = $1
         GROUP BY customer_email
       ) as customer_orders`,
      [tenant_id]
    );

    // Customer lifetime value
    const clvResult = await db.query(
      `SELECT 
        customer_email,
        COUNT(*) as total_orders,
        SUM(total) as lifetime_value
       FROM orders
       WHERE tenant_id = $1
       GROUP BY customer_email
       ORDER BY lifetime_value DESC
       LIMIT 10`,
      [tenant_id]
    );

    const response = {
      overview: {
        totalCustomers: parseInt(customerTypeResult.rows[0].total_customers || 0),
        newCustomers: parseInt(customerTypeResult.rows[0].new_customers || 0),
        returningCustomers: parseInt(customerTypeResult.rows[0].returning_customers || 0)
      },
      topCustomers: clvResult.rows.map(row => ({
        email: row.customer_email,
        orders: parseInt(row.total_orders),
        lifetimeValue: parseFloat(row.lifetime_value)
      }))
    };

    await redis.setex(cacheKey, 600, JSON.stringify(response));
    res.json(response);
  } catch (error) {
    console.error('Error fetching customer analytics:', error);
    res.status(500).json({ error: 'Failed to fetch customer analytics' });
  }
});

// GET /api/analytics/conversion/:tenant_id - Conversion metrics
app.get('/api/analytics/conversion/:tenant_id', async (req, res) => {
  try {
    const { tenant_id } = req.params;

    const cacheKey = `analytics:conversion:${tenant_id}`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      return res.json(JSON.parse(cached));
    }

    // This is a simplified version - in production you'd track page views
    const ordersResult = await db.query(
      `SELECT COUNT(*) as completed_orders FROM orders WHERE tenant_id = $1 AND status != 'cancelled'`,
      [tenant_id]
    );

    const customersResult = await db.query(
      `SELECT COUNT(*) as total_customers FROM customers WHERE tenant_id = $1`,
      [tenant_id]
    );

    const totalOrders = parseInt(ordersResult.rows[0].completed_orders || 0);
    const totalCustomers = parseInt(customersResult.rows[0].total_customers || 0);
    const conversionRate = totalCustomers > 0 ? (totalOrders / totalCustomers) * 100 : 0;

    const response = {
      completedOrders: totalOrders,
      totalCustomers: totalCustomers,
      conversionRate: parseFloat(conversionRate.toFixed(2))
    };

    await redis.setex(cacheKey, 300, JSON.stringify(response));
    res.json(response);
  } catch (error) {
    console.error('Error fetching conversion analytics:', error);
    res.status(500).json({ error: 'Failed to fetch conversion analytics' });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`📊 Analytics Service running on port ${PORT}`);
  console.log(`🔗 Health check: http://localhost:${PORT}/health`);
});

process.on('SIGTERM', async () => {
  await db.end();
  await redis.quit();
  process.exit(0);
});
