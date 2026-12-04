import { PrismaClient } from '@prisma/client';

const p = new PrismaClient();
(async () => {
  const brands = await p.brand.findMany({
    select: { id: true, slug: true, name: true },
    orderBy: { name: 'asc' },
  });
  console.log('brands', brands.length, brands.map((b) => b.slug).join(', '));
  console.log(
    'target',
    brands.filter((b) => /falto|sihoo/i.test(`${b.slug} ${b.name}`)),
  );
  const cat = await p.category.findUnique({
    where: { slug: 'stulya-ofisnye-i-rabochie' },
    select: { id: true, name: true, slug: true, isActive: true },
  });
  console.log('category', cat);
  const tag = await p.catalogTag.findUnique({
    where: { slug: 'ofis' },
    select: { id: true, slug: true, name: true },
  });
  console.log('tag', tag);
  const skus = ['SY-1033-BK', 'FDM02-W-BLUE', 'M18-025-BK'];
  const existing = await p.productVariant.findMany({
    where: { sku: { in: skus } },
    select: { sku: true, productId: true },
  });
  console.log('existing sample skus', existing);
  await p.$disconnect();
})().catch(async (e) => {
  console.error(e);
  await p.$disconnect();
  process.exit(1);
});
