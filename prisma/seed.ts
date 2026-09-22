import { PrismaClient } from '../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as dotenv from 'dotenv';

dotenv.config();

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }),
});

const BUSINESS_ID = 'cmpczco6i0003ccu9r05jci86';

const products = [
  // Footwear
  { name: 'Nike Air Force 1 White', description: 'Classic white leather sneakers, all sizes', category: 'Footwear', price: 45000, stockCount: 12 },
  { name: 'Adidas Yeezy Boost 350 V2', description: 'Cream white colourway, limited edition', category: 'Footwear', price: 120000, stockCount: 3 },
  { name: 'Nike Air Max 90', description: 'Black/white colourway, mesh upper', category: 'Footwear', price: 52000, stockCount: 8 },
  { name: 'Jordan 4 Retro Military Black', description: 'Military black colourway, premium leather', category: 'Footwear', price: 95000, stockCount: 0 },
  { name: 'New Balance 550 White Green', description: 'White with green accents, retro basketball style', category: 'Footwear', price: 48000, stockCount: 6 },
  { name: 'Adidas Campus 00s Black', description: 'Classic suede campus in black', category: 'Footwear', price: 38000, stockCount: 15 },

  // Clothing
  { name: 'Essentials Hoodie Grey', description: 'Oversized fit, heavyweight fleece, Fear of God Essentials', category: 'Clothing', price: 35000, stockCount: 10 },
  { name: 'Nike Tech Fleece Joggers Black', description: 'Slim fit, tapered leg, zip pockets', category: 'Clothing', price: 28000, stockCount: 7 },
  { name: 'Stussy Logo Tee White', description: 'Cotton crew neck tee, classic Stussy branding', category: 'Clothing', price: 15000, stockCount: 20 },
  { name: 'Carhartt WIP Cargo Pants Khaki', description: 'Relaxed fit, multiple pockets, durable cotton', category: 'Clothing', price: 32000, stockCount: 5 },
  { name: 'Ralph Lauren Polo Shirt Navy', description: 'Classic fit, pique cotton, embroidered pony', category: 'Clothing', price: 22000, stockCount: 0 },

  // Accessories
  { name: 'Apple AirPods Pro 2', description: 'Active noise cancellation, USB-C, MagSafe case', category: 'Accessories', price: 95000, stockCount: 4 },
  { name: 'Samsung Galaxy Buds FE', description: 'Active noise cancellation, IPX2, long battery', category: 'Accessories', price: 45000, stockCount: 9 },
  { name: 'Casio G-Shock DW-5600', description: 'Classic square digital watch, 200m water resistant', category: 'Accessories', price: 55000, stockCount: 3 },
  { name: 'Ray-Ban Wayfarer Sunglasses', description: 'Classic black frame, green lenses, UV protection', category: 'Accessories', price: 68000, stockCount: 6 },
  { name: 'Nike Dri-FIT Cap Black', description: 'Adjustable closure, moisture-wicking fabric', category: 'Accessories', price: 8000, stockCount: 25 },

  // Bags
  { name: 'Nike Heritage Backpack', description: '25L capacity, laptop sleeve, durable polyester', category: 'Bags', price: 18000, stockCount: 11 },
  { name: 'Herschel Retreat Backpack', description: 'Vintage style, padded straps, drawcord closure', category: 'Bags', price: 28000, stockCount: 4 },
  { name: 'Adidas Crossbody Bag Black', description: 'Compact sling bag, adjustable strap, zip closure', category: 'Bags', price: 12000, stockCount: 14 },

  // Fragrances
  { name: 'Dior Sauvage EDT 100ml', description: 'Fresh and spicy, bergamot and pepper notes', category: 'Fragrances', price: 85000, stockCount: 2 },
  { name: 'Versace Eros EDT 100ml', description: 'Bold and masculine, mint, vanilla, tonka bean', category: 'Fragrances', price: 65000, stockCount: 5 },
];

async function main() {
  // Set business to live
  await prisma.business.update({
    where: { id: BUSINESS_ID },
    data: {
      isLive: true,
      onboardingStatus: 'LIVE',
      onboardingPath: 'NEW',
      businessName: 'DrippyHub NG',
      aiTone: 'friendly and streetwise',
      aiGreeting: 'Yo! Welcome to DrippyHub 🔥 What can I help you find today?',
      customInstructions: 'Prices are in Nigerian Naira (NGN). Delivery takes 2-5 business days within Lagos, 5-7 days outside Lagos. Free delivery on orders above 100,000 NGN.',
    },
  });

  // Clear existing products for this business
  await prisma.product.deleteMany({ where: { businessId: BUSINESS_ID } });

  // Seed products
  await prisma.product.createMany({
    data: products.map((p) => ({
      businessId: BUSINESS_ID,
      name: p.name,
      description: p.description,
      category: p.category,
      price: p.price,
      stockCount: p.stockCount,
      isActive: true,
    })),
  });

  console.log(`Seeded ${products.length} products for business ${BUSINESS_ID}`);
  console.log('Business set to isLive=true, onboardingStatus=LIVE');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
