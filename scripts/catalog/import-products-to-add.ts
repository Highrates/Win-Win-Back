/**
 * Импорт full-pack семейств из products_to_add/_report/families.json.
 * Цена вариантов = 0 (проставить вручную в админке).
 *
 * Usage (из backend/):
 *   npm run catalog:import-products-to-add -- --dry-run
 *   npm run catalog:import-products-to-add -- --limit=1
 *   npm run catalog:import-products-to-add -- --only-family=FALTO::DUO GINI
 *   npm run catalog:import-products-to-add -- --apply
 *
 * Без --apply только dry-run (безопасный дефолт).
 *
 * Env: DATABASE_URL + S3_* (на проде) либо локальные uploads в development.
 */
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { Prisma, PrismaClient, ProductPriceMode } from '@prisma/client';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
/** Minimal slug helpers (mirror catalog slug-transliteration; keep script self-contained for prod). */
const CYR_TO_LAT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '',
  э: 'e', ю: 'yu', я: 'ya',
};
function transliterateRu(input: string): string {
  return [...input.toLowerCase()].map((ch) => CYR_TO_LAT[ch] ?? ch).join('');
}
function slugifyProductBase(name: string): string {
  return (
    transliterateRu(name).replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 72) ||
    'product'
  );
}
function slugifyVariantLabel(name: string): string {
  const raw = name.trim().toLowerCase();
  if (!raw) return '';
  let s = '';
  for (const ch of raw) {
    const lower = ch.toLowerCase();
    if (CYR_TO_LAT[lower]) s += CYR_TO_LAT[lower];
    else if (/[a-z0-9]/.test(ch)) s += ch;
    else if (/\s/.test(ch) || ch === '-' || ch === '_') s += '-';
  }
  return s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

// Load backend/.env if present (no dotenv dependency required)
(() => {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    if (process.env[key] != null && process.env[key] !== '') continue;
    let val = m[2]!.trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
})();

const prisma = new PrismaClient();

const CATEGORY_SLUG = 'stulya-ofisnye-i-rabochie';
const TAG_SLUG = 'ofis';
const APPLY = process.argv.includes('--apply');
const DRY = !APPLY || process.argv.includes('--dry-run');

function arg(name: string): string | undefined {
  const p = `--${name}=`;
  return process.argv.find((a) => a.startsWith(p))?.slice(p.length);
}

type VariantIn = {
  sku: string;
  nameRu: string | null;
  boxDimsMm: string | null;
  weightGrossKg: string | null;
  weightNetKg: string | null;
  volumeM3: string | null;
  frameColor: string | null;
  upholsteryColor: string | null;
  upholsteryMaterial: string | null;
  baseMaterial: string | null;
  photos: { white: string[]; detail: string[]; material: string[] };
};

type FamilyIn = {
  familyKey: string;
  brand: string;
  productTitle: string;
  variants: VariantIn[];
};

type FamiliesFile = {
  brandMaterialsPlan: Array<{
    brand: string;
    elementsSuggested: Array<{
      name: string;
      materials: Array<{ material: string; colors: string[] }>;
    }>;
  }>;
  families: FamilyIn[];
};

type ColorRef = { materialName: string; colorName: string; id: string };

type Storage = {
  mode: 's3' | 'local';
  upload(buffer: Buffer, key: string, contentType: string): Promise<string>;
};

function parseBoxDims(raw: string | null): { l?: number; w?: number; h?: number } {
  if (!raw) return {};
  const m = raw.replace(/[х×X]/gi, 'x').match(/(\d+(?:[.,]\d+)?)\s*x\s*(\d+(?:[.,]\d+)?)\s*x\s*(\d+(?:[.,]\d+)?)/i);
  if (!m) return {};
  const n = (s: string) => Math.round(Number(s.replace(',', '.')));
  return { l: n(m[1]!), w: n(m[2]!), h: n(m[3]!) };
}

function parseDecimal(raw: string | null): Prisma.Decimal | null {
  if (raw == null || String(raw).trim() === '') return null;
  const n = Number(String(raw).replace(',', '.').replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(n)) return null;
  return new Prisma.Decimal(n);
}

function brandSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'brand';
}

function mimeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

function createStorage(): Storage {
  const bucket = process.env.S3_BUCKET?.trim();
  const accessKey =
    process.env.S3_ACCESS_KEY_ID?.trim() || process.env.AWS_ACCESS_KEY_ID?.trim();
  const secret =
    process.env.S3_SECRET_ACCESS_KEY?.trim() || process.env.AWS_SECRET_ACCESS_KEY?.trim();
  const publicBase = process.env.S3_PUBLIC_BASE_URL?.replace(/\/+$/, '');
  const region = process.env.S3_REGION?.trim() || 'ru-central1';
  const endpoint = process.env.S3_ENDPOINT?.trim() || undefined;
  const forcePath =
    process.env.S3_FORCE_PATH_STYLE === '1' || process.env.S3_FORCE_PATH_STYLE === 'true';

  if (bucket && accessKey && secret && publicBase) {
    const client = new S3Client({
      region,
      endpoint,
      credentials: { accessKeyId: accessKey, secretAccessKey: secret },
      forcePathStyle: forcePath,
    });
    return {
      mode: 's3',
      async upload(buffer, key, contentType) {
        const k = key.replace(/^\/+/, '');
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: k,
            Body: buffer,
            ContentType: contentType,
          }),
        );
        return `${publicBase}/${k}`;
      },
    };
  }

  const nodeEnv = process.env.NODE_ENV || 'development';
  if (nodeEnv === 'production') {
    throw new Error(
      'S3 не настроен (S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY / S3_PUBLIC_BASE_URL). На production локальные uploads запрещены.',
    );
  }

  const cwd = process.cwd().replace(/\/+$/, '');
  const backendRoot = cwd.endsWith('/backend') ? cwd : path.join(cwd, 'backend');
  const root =
    process.env.LOCAL_UPLOADS_DIR?.trim() ||
    path.join(backendRoot, '.data', 'local-uploads');
  const publicUrl = (
    process.env.LOCAL_UPLOADS_PUBLIC_URL?.trim() ||
    `http://127.0.0.1:${process.env.PORT ?? 3001}`
  ).replace(/\/+$/, '');

  return {
    mode: 'local',
    async upload(buffer, key, _contentType) {
      const k = key.replace(/^\/+/, '');
      const full = path.join(root, k);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, buffer);
      return `${publicUrl}/uploads/${k}`;
    },
  };
}

async function allocateUniqueSku(desired: string, reserved: Set<string>): Promise<string> {
  const base = desired.trim();
  if (!base) throw new Error('Empty sku');
  for (let n = 0; n < 100; n++) {
    const candidate = n === 0 ? base : `${base}.${n}`;
    if (reserved.has(candidate)) continue;
    const clash = await prisma.productVariant.findFirst({
      where: { sku: candidate },
      select: { id: true },
    });
    if (!clash) {
      reserved.add(candidate);
      return candidate;
    }
  }
  throw new Error(`Cannot allocate sku from ${base}`);
}

async function allocateProductSlug(baseName: string): Promise<string> {
  const base = slugifyProductBase(baseName);
  for (let n = 0; n < 100; n++) {
    const candidate = n === 0 ? base : `${base}-${n}`;
    const clash = await prisma.product.findUnique({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!clash) return candidate;
  }
  throw new Error(`Cannot allocate product slug from ${baseName}`);
}

async function ensureBrand(name: string): Promise<{ id: string; name: string; slug: string }> {
  const slug = brandSlug(name);
  const existing = await prisma.brand.findFirst({
    where: {
      OR: [{ slug }, { name: { equals: name, mode: 'insensitive' } }],
    },
  });
  if (existing) return existing;
  if (DRY) {
    console.log(`  [dry] create brand ${name} (${slug})`);
    return { id: `dry-brand-${slug}`, name, slug };
  }
  return prisma.brand.create({
    data: { name, slug, isActive: true, sortOrder: 100 },
  });
}

async function ensureBrandMaterials(
  brandId: string,
  brandName: string,
  plan: FamiliesFile['brandMaterialsPlan'][number] | undefined,
  storage: Storage,
  sourceDir: string,
  materialPhotoByColor: Map<string, string>,
): Promise<Map<string, ColorRef>> {
  const map = new Map<string, ColorRef>(); // `${material}::${color}` → ref
  if (!plan) return map;

  let matSort = 0;
  for (const el of plan.elementsSuggested) {
    for (const mat of el.materials) {
      matSort += 1;
      let material = DRY
        ? null
        : await prisma.brandMaterial.findFirst({
            where: { brandId, name: mat.material },
          });
      if (!material && !DRY) {
        material = await prisma.brandMaterial.create({
          data: { brandId, name: mat.material, sortOrder: matSort },
        });
      }
      if (DRY && !material) {
        console.log(`  [dry] brandMaterial ${brandName}/${mat.material}`);
      }

      let colorSort = 0;
      for (const colorName of mat.colors) {
        colorSort += 1;
        const key = `${mat.material}::${colorName}`;
        if (DRY) {
          map.set(key, {
            materialName: mat.material,
            colorName,
            id: `dry-color-${brandSlug(brandName)}-${matSort}-${colorSort}`,
          });
          continue;
        }
        let color = await prisma.brandMaterialColor.findFirst({
          where: { brandMaterialId: material!.id, name: colorName },
        });
        if (!color) {
          let imageUrl: string | undefined;
          const swatchRel = materialPhotoByColor.get(
            `${brandName}::${mat.material}::${colorName}`.toUpperCase(),
          );
          if (swatchRel) {
            const abs = path.join(sourceDir, swatchRel);
            if (fs.existsSync(abs)) {
              const buf = fs.readFileSync(abs);
              const keyPath = `objects/import/${brandSlug(brandName)}/swatches/${brandSlug(mat.material)}-${brandSlug(colorName)}-${randomBytes(4).toString('hex')}${path.extname(abs).toLowerCase() || '.jpg'}`;
              imageUrl = await storage.upload(buf, keyPath, mimeFor(abs));
            }
          }
          color = await prisma.brandMaterialColor.create({
            data: {
              brandMaterialId: material!.id,
              name: colorName,
              sortOrder: colorSort,
              imageUrl: imageUrl ?? null,
            },
          });
        }
        map.set(key, {
          materialName: mat.material,
          colorName,
          id: color.id,
        });
      }
    }
  }
  return map;
}

function pickColorId(
  map: Map<string, ColorRef>,
  materialName: string | null,
  colorName: string | null,
): string | null {
  if (!materialName || !colorName) return null;
  const direct = map.get(`${materialName}::${colorName}`);
  if (direct) return direct.id;
  // case-insensitive fallback
  const want = `${materialName}::${colorName}`.toLowerCase();
  for (const [k, v] of map) {
    if (k.toLowerCase() === want) return v.id;
  }
  return null;
}

async function main() {
  const cwd = process.cwd();
  const defaultDir = fs.existsSync(path.join(cwd, 'products_to_add'))
    ? path.join(cwd, 'products_to_add')
    : path.join(cwd, '..', 'products_to_add');
  const sourceDir = path.resolve(arg('dir') ?? defaultDir);
  const familiesPath = path.join(sourceDir, '_report', 'families.json');
  if (!fs.existsSync(familiesPath)) {
    throw new Error(`Нет ${familiesPath}. Сначала: npm run catalog:products-to-add-families`);
  }

  const data = JSON.parse(fs.readFileSync(familiesPath, 'utf8')) as FamiliesFile;
  const onlyFamily = arg('only-family');
  const limit = arg('limit') ? Number(arg('limit')) : undefined;

  let families = data.families;
  if (onlyFamily) {
    families = families.filter((f) => f.familyKey === onlyFamily);
    if (!families.length) throw new Error(`Family not found: ${onlyFamily}`);
  }
  if (limit != null && Number.isFinite(limit)) {
    families = families.slice(0, limit);
  }

  const storage = createStorage();
  console.log(`\n=== Import products_to_add ${DRY ? '(DRY RUN)' : '(APPLY)'} ===`);
  console.log(`source:   ${sourceDir}`);
  console.log(`families: ${families.length}`);
  console.log(`storage:  ${storage.mode}`);
  console.log(`db host:  ${(process.env.DATABASE_URL || '').match(/@([^/]+)/)?.[1] ?? '?'}`);

  let category = await prisma.category.findUnique({
    where: { slug: CATEGORY_SLUG },
    select: { id: true, name: true, slug: true },
  });
  if (!category) {
    const msg = `Category slug="${CATEGORY_SLUG}" не найдена. На проде: catalog:seed-v1.`;
    if (!DRY) throw new Error(msg);
    console.warn(`  WARN ${msg} (dry-run продолжается)`);
    category = { id: 'dry-category', name: CATEGORY_SLUG, slug: CATEGORY_SLUG };
  }
  console.log(`category: ${category.name} (${category.slug})`);

  let tag = await prisma.catalogTag.findUnique({
    where: { slug: TAG_SLUG },
    select: { id: true, slug: true },
  });
  if (!tag) {
    const msg = `CatalogTag slug="${TAG_SLUG}" не найден. npm run catalog:seed-tags`;
    if (!DRY) throw new Error(msg);
    console.warn(`  WARN ${msg} (dry-run продолжается)`);
    tag = { id: 'dry-tag', slug: TAG_SLUG };
  }

  // Collect first material photo per brand/material/color for swatches
  const materialPhotoByColor = new Map<string, string>();
  for (const f of data.families) {
    for (const v of f.variants) {
      const mat = v.upholsteryMaterial;
      const col = v.upholsteryColor;
      const photo = v.photos.material[0];
      if (!mat || !col || !photo) continue;
      const key = `${f.brand}::${mat}::${col}`.toUpperCase();
      if (!materialPhotoByColor.has(key)) materialPhotoByColor.set(key, photo);
    }
  }

  const brandIds = new Map<string, string>();
  const brandColorMaps = new Map<string, Map<string, ColorRef>>();

  for (const brandName of [...new Set(families.map((f) => f.brand))]) {
    const brand = await ensureBrand(brandName);
    brandIds.set(brandName, brand.id);
    const plan = data.brandMaterialsPlan.find((p) => p.brand === brandName);
    console.log(`\nBrand materials: ${brandName}`);
    const colorMap = await ensureBrandMaterials(
      brand.id,
      brandName,
      plan,
      storage,
      sourceDir,
      materialPhotoByColor,
    );
    brandColorMaps.set(brandName, colorMap);
    console.log(`  colors ready: ${colorMap.size}`);
  }

  const reservedSkus = new Set<string>();
  const report: Array<Record<string, string | number>> = [];
  let createdProducts = 0;
  let createdVariants = 0;
  let skipped = 0;

  for (const family of families) {
    console.log(`\n--- ${family.familyKey} (${family.variants.length} var) ---`);
    const brandId = brandIds.get(family.brand)!;
    const colorMap = brandColorMaps.get(family.brand)!;

    const skus = family.variants.map((v) => v.sku);
    const existing = await prisma.productVariant.findMany({
      where: { sku: { in: skus } },
      select: { sku: true, productId: true },
    });
    if (existing.length) {
      console.log(
        `  SKIP: уже есть SKU ${existing.map((e) => e.sku).join(', ')}`,
      );
      skipped += 1;
      report.push({
        familyKey: family.familyKey,
        status: 'skipped-existing-sku',
        skus: existing.map((e) => e.sku).join('|'),
      });
      continue;
    }

    // Validate color mappings before write
    const selectionPlan: Array<{
      variant: VariantIn;
      upholsteryColorId: string | null;
      frameColorId: string | null;
    }> = [];
    for (const v of family.variants) {
      const upholsteryColorId = pickColorId(
        colorMap,
        v.upholsteryMaterial,
        v.upholsteryColor,
      );
      const frameColorId = pickColorId(colorMap, 'Каркас', v.frameColor);
      if (!upholsteryColorId) {
        console.warn(
          `  WARN ${v.sku}: нет цвета обивки ${v.upholsteryMaterial}/${v.upholsteryColor}`,
        );
      }
      if (!frameColorId && v.frameColor) {
        console.warn(`  WARN ${v.sku}: нет цвета каркаса Каркас/${v.frameColor}`);
      }
      selectionPlan.push({ variant: v, upholsteryColorId, frameColorId });
    }

    const productSlug = await allocateProductSlug(family.productTitle);
    console.log(`  product: ${family.productTitle} → ${productSlug}`);

    if (DRY) {
      for (const v of family.variants) {
        const photoCount =
          v.photos.white.length + v.photos.detail.length + v.photos.material.length;
        console.log(`  [dry] variant ${v.sku} photos=${photoCount} price=0`);
      }
      createdProducts += 1;
      createdVariants += family.variants.length;
      report.push({
        familyKey: family.familyKey,
        status: 'dry-ok',
        slug: productSlug,
        variants: family.variants.length,
      });
      continue;
    }

    // Upload all images first (outside transaction)
    type Uploaded = { url: string; alt: string; kind: string; sku: string; sort: number };
    const uploadedBySku = new Map<string, Uploaded[]>();
    let globalSort = 0;
    for (const v of family.variants) {
      const list: Uploaded[] = [];
      const groups: Array<{ kind: string; files: string[] }> = [
        { kind: 'white', files: v.photos.white },
        { kind: 'detail', files: v.photos.detail },
        { kind: 'material', files: v.photos.material },
      ];
      for (const g of groups) {
        for (const rel of g.files) {
          const abs = path.join(sourceDir, rel);
          if (!fs.existsSync(abs)) {
            console.warn(`  missing photo: ${rel}`);
            continue;
          }
          const buf = fs.readFileSync(abs);
          const ext = path.extname(abs).toLowerCase() || '.jpg';
          const keyPath = `objects/import/${brandSlug(family.brand)}/${v.sku}/${g.kind}-${String(++globalSort).padStart(3, '0')}-${randomBytes(3).toString('hex')}${ext}`;
          const url = await storage.upload(buf, keyPath, mimeFor(abs));
          list.push({
            url,
            alt: `${family.productTitle} ${v.sku}`,
            kind: g.kind,
            sku: v.sku,
            sort: list.length,
          });
        }
      }
      uploadedBySku.set(v.sku, list);
      console.log(`  uploaded ${v.sku}: ${list.length} images`);
    }

    const productId = await prisma.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          name: family.productTitle,
          slug: productSlug,
          categoryId: category.id,
          brandId,
          isActive: true,
          sortOrder: 0,
          catalogTags: { create: [{ tagId: tag.id }] },
        },
      });

      // Product gallery = all images in sku order (white first within sku)
      const allImages: Uploaded[] = [];
      for (const v of family.variants) {
        allImages.push(...(uploadedBySku.get(v.sku) ?? []));
      }
      if (allImages.length === 0) {
        throw new Error(`No images for family ${family.familyKey}`);
      }
      const imageRows: Array<{ id: string; url: string; sku: string; idx: number }> = [];
      for (let i = 0; i < allImages.length; i++) {
        const img = allImages[i]!;
        const row = await tx.productImage.create({
          data: {
            productId: product.id,
            url: img.url,
            alt: img.alt,
            sortOrder: i,
          },
        });
        imageRows.push({ id: row.id, url: row.url, sku: img.sku, idx: i });
      }

      const modification = await tx.productModification.create({
        data: {
          productId: product.id,
          name: 'Стандарт',
          modificationSlug: 'standart',
          sortOrder: 0,
        },
      });

      const elUph = await tx.productElement.create({
        data: { productId: product.id, name: 'Обивка', sortOrder: 0 },
      });
      const elFrame = await tx.productElement.create({
        data: { productId: product.id, name: 'Каркас', sortOrder: 1 },
      });

      // Availability pool = union of colors used by variants
      const uphIds = new Set<string>();
      const frameIds = new Set<string>();
      for (const s of selectionPlan) {
        if (s.upholsteryColorId) uphIds.add(s.upholsteryColorId);
        if (s.frameColorId) frameIds.add(s.frameColorId);
      }
      let aSort = 0;
      for (const id of uphIds) {
        await tx.productElementMaterialColor.create({
          data: {
            productElementId: elUph.id,
            brandMaterialColorId: id,
            sortOrder: aSort++,
          },
        });
      }
      aSort = 0;
      for (const id of frameIds) {
        await tx.productElementMaterialColor.create({
          data: {
            productElementId: elFrame.id,
            brandMaterialColorId: id,
            sortOrder: aSort++,
          },
        });
      }

      let vSort = 0;
      for (const s of selectionPlan) {
        const v = s.variant;
        const dims = parseBoxDims(v.boxDimsMm);
        const sku = await allocateUniqueSku(v.sku, reservedSkus);
        const labelParts = [
          v.upholsteryColor,
          v.frameColor && v.frameColor !== v.upholsteryColor ? `каркас ${v.frameColor}` : null,
        ].filter(Boolean);
        const variantLabel = labelParts.join(' / ') || v.sku;
        let variantSlug = slugifyVariantLabel(variantLabel) || slugifyVariantLabel(v.sku) || `v-${vSort}`;
        // ensure unique per product
        for (let n = 0; n < 50; n++) {
          const candidate = n === 0 ? variantSlug : `${variantSlug}-${n}`;
          const clash = await tx.productVariant.findFirst({
            where: { productId: product.id, variantSlug: candidate },
            select: { id: true },
          });
          if (!clash) {
            variantSlug = candidate;
            break;
          }
        }

        const variant = await tx.productVariant.create({
          data: {
            productId: product.id,
            modificationId: modification.id,
            sortOrder: vSort,
            isDefault: vSort === 0,
            isActive: true,
            variantLabel,
            variantSlug,
            sku,
            lengthMm: dims.l ?? null,
            widthMm: dims.w ?? null,
            heightMm: dims.h ?? null,
            volumeLiters: parseDecimal(v.volumeM3),
            weightKg: parseDecimal(v.weightGrossKg),
            netWeightKg: parseDecimal(v.weightNetKg),
            price: new Prisma.Decimal(0),
            currency: 'RUB',
            priceMode: ProductPriceMode.MANUAL,
            costPriceCny: null,
          },
        });

        const selections: Array<{
          productElementId: string;
          brandMaterialColorId: string;
        }> = [];
        if (s.upholsteryColorId && uphIds.size > 0) {
          selections.push({
            productElementId: elUph.id,
            brandMaterialColorId: s.upholsteryColorId,
          });
        }
        if (s.frameColorId && frameIds.size > 0) {
          selections.push({
            productElementId: elFrame.id,
            brandMaterialColorId: s.frameColorId,
          });
        }
        if (selections.length) {
          await tx.productVariantElementSelection.createMany({
            data: selections.map((sel) => ({
              variantId: variant.id,
              productElementId: sel.productElementId,
              brandMaterialColorId: sel.brandMaterialColorId,
            })),
          });
        }

        const variantImages = imageRows.filter((r) => r.sku === v.sku);
        if (variantImages.length) {
          await tx.productVariantProductImage.createMany({
            data: variantImages.map((r, i) => ({
              variantId: variant.id,
              productImageId: r.id,
              sortOrder: i,
            })),
          });
        }

        vSort += 1;
        createdVariants += 1;
      }

      return product.id;
    });

    createdProducts += 1;
    console.log(`  CREATED productId=${productId}`);
    report.push({
      familyKey: family.familyKey,
      status: 'created',
      productId,
      slug: productSlug,
      variants: family.variants.length,
    });
  }

  const outDir = path.join(sourceDir, '_report');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(
    outDir,
    DRY ? 'import-dry-run.json' : 'import-result.json',
  );
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        dry: DRY,
        storage: storage.mode,
        createdProducts,
        createdVariants,
        skipped,
        report,
      },
      null,
      2,
    ),
    'utf8',
  );

  console.log(`\n=== DONE ===`);
  console.log(`created products: ${createdProducts}`);
  console.log(`created variants: ${createdVariants}`);
  console.log(`skipped:          ${skipped}`);
  console.log(`report: ${outPath}`);
  if (!DRY) {
    console.log(`\nNext: npm run meili:reindex  (если Meilisearch включён)`);
    console.log(`Цены: админка → варианты → price (сейчас 0).`);
  } else {
    console.log(`\nЧтобы записать: npm run catalog:import-products-to-add -- --apply`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
