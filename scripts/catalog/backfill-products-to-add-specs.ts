/**
 * Дозаливка technicalSpecs + additionalInfoHtml из Excel характеристик
 * для товаров, импортированных из products_to_add (матч по SKU вариантов).
 *
 *   npm run catalog:backfill-products-to-add-specs -- --dry-run
 *   npm run catalog:backfill-products-to-add-specs -- --apply
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ExcelJS from 'exceljs';
import { PrismaClient } from '@prisma/client';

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
const APPLY = process.argv.includes('--apply');
const DRY = !APPLY || process.argv.includes('--dry-run');

function arg(name: string): string | undefined {
  const p = `--${name}=`;
  return process.argv.find((a) => a.startsWith(p))?.slice(p.length);
}

function cellText(value: ExcelJS.CellValue): string | null {
  if (value == null || value === '') return null;
  if (typeof value === 'object') {
    if ('richText' in value && Array.isArray((value as ExcelJS.CellRichTextValue).richText)) {
      const t = (value as ExcelJS.CellRichTextValue).richText.map((x) => x.text).join('').trim();
      return t || null;
    }
    if ('text' in value && typeof (value as ExcelJS.CellHyperlinkValue).text === 'string') {
      const t = String((value as ExcelJS.CellHyperlinkValue).text).trim();
      return t || null;
    }
    if ('result' in value) {
      const r = (value as ExcelJS.CellFormulaValue).result;
      if (r == null || r === '') return null;
      return String(r).trim() || null;
    }
    return null;
  }
  return String(value).trim() || null;
}

/** Убрать китайские скобки/иероглифы, подчистить хвосты. */
function cleanRu(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  let s = String(raw)
    .replace(/（[^）]*）/g, '')
    .replace(/[\u4e00-\u9fff]+/g, '')
    .replace(/[，、]/g, ',')
    .replace(/\s+/g, ' ')
    .replace(/[,\s]+$/g, '')
    .trim();
  // "Samhongsa...3" / "POM3" — цифра после латиницы или ")"
  s = s.replace(/([A-Za-z)])\d+\s*$/g, '$1');
  // "мягкие50" — цифры после слова (2+ кириллицы). Не трогаем «х430» в габаритах.
  s = s.replace(/([А-Яа-яЁё]{2,})\d+\s*$/g, '$1');
  s = s.replace(/[,\s]+$/g, '').replace(/\s{2,}/g, ' ').replace(/\s+,/g, ',').trim();
  return s || null;
}

function rangeLine(label: string, min: string | null, max: string | null, unit = 'см'): string | null {
  const a = cleanRu(min);
  const b = cleanRu(max);
  if (!a && !b) return null;
  if (a && b && a !== b) {
    // Иногда в Excel min уже «37-40», а max — одно число → не делаем «37-40–37»
    if (/[-–—]/.test(a)) return `${label}: ${a} ${unit}`;
    if (/[-–—]/.test(b)) return `${label}: ${b} ${unit}`;
    return `${label}: ${a}–${b} ${unit}`;
  }
  return `${label}: ${a || b} ${unit}`;
}

function line(label: string, value: string | null, unit?: string): string | null {
  const v = cleanRu(value);
  if (!v) return null;
  return unit ? `${label}: ${v} ${unit}` : `${label}: ${v}`;
}

type SpecCols = Record<number, string | null>;

function buildTechnicalSpecs(c: SpecCols): string {
  const blocks: string[] = [];

  const user: string[] = [];
  const uh = cleanRu(c[10]);
  if (uh) user.push(`Рост пользователя: ${uh} см`);
  const uw = line('Рекомендуемый вес пользователя', c[11], 'кг');
  if (uw) user.push(uw);
  if (user.length) blocks.push(['Для кого', ...user].join('\n'));

  const chair: string[] = [];
  const ch = rangeLine('Высота кресла', c[12], c[13]);
  if (ch) chair.push(ch);
  const cw = line('Ширина кресла', c[14], 'см');
  if (cw) chair.push(cw);
  const unfold = line('Длина в разложенном состоянии', c[15], 'см');
  if (unfold) chair.push(unfold);
  const ott = line('Размер оттоманки', c[16], 'см');
  if (ott) chair.push(ott);
  if (chair.length) blocks.push(['Габариты', ...chair].join('\n'));

  const back: string[] = [];
  const bh = rangeLine('Высота спинки', c[17], c[18]);
  if (bh) back.push(bh);
  const bw = line('Ширина спинки', c[19], 'см');
  if (bw) back.push(bw);
  if (back.length) blocks.push(['Спинка (размеры)', ...back].join('\n'));

  const seat: string[] = [];
  const sh = rangeLine('Высота сиденья', c[20], c[21]);
  if (sh) seat.push(sh);
  const sw = line('Ширина сиденья', c[22], 'см');
  if (sw) seat.push(sw);
  const sd = rangeLine('Глубина сиденья', c[23], c[24]);
  if (sd) seat.push(sd);
  if (seat.length) blocks.push(['Сиденье (размеры)', ...seat].join('\n'));

  const arms: string[] = [];
  const ah = rangeLine('Высота подлокотников', c[25], c[26]);
  if (ah) arms.push(ah);
  const base = line('Размер крестовины', c[27], 'см');
  if (base) arms.push(base);
  const hh = rangeLine('Высота подголовника', c[28], c[29]);
  if (hh) arms.push(hh);
  if (arms.length) blocks.push(['Подлокотники и база', ...arms].join('\n'));

  const conf: string[] = [];
  for (const [label, col] of [
    ['Подголовник', 30],
    ['Спинка', 31],
    ['Поясничный упор (давление)', 32],
    ['Тип поясничного упора', 33],
    ['Сиденье', 34],
    ['Подлокотники', 35],
    ['Механизм', 36],
    ['Фиксации отклонения', 37],
    ['Углы отклонения спинки', 38],
    ['Газлифт', 39],
    ['Колёса', 40],
  ] as const) {
    const l = line(label, c[col]);
    if (l) conf.push(l);
  }
  if (conf.length) blocks.push(['Конфигурация', ...conf].join('\n'));

  const pack: string[] = [];
  const box = cleanRu(c[5]);
  if (box) pack.push(`Габариты коробки: ${box} мм`);
  const gross = line('Вес брутто', c[6], 'кг');
  if (gross) pack.push(gross);
  const net = line('Вес нетто', c[7], 'кг');
  if (net) pack.push(net);
  const vol = line('Объём коробки', c[8], 'м³');
  if (vol) pack.push(vol);
  const country = cleanRu(c[49]);
  if (country) pack.push(`Страна изготовитель: ${country}`);
  if (pack.length) blocks.push(['Упаковка и происхождение', ...pack].join('\n'));

  return blocks.join('\n\n').trim();
}

function buildAdditionalInfoHtml(c: SpecCols): string | null {
  const feats = [c[45], c[46], c[47], c[48]]
    .map((x) => cleanRu(x))
    .filter((x): x is string => Boolean(x));
  if (!feats.length) return null;
  const items = feats.map((f) => `<li>${escapeHtml(f)}</li>`).join('');
  return `<ul>${items}</ul>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function parseExcel(xlsxPath: string): Promise<Map<string, SpecCols & { name: string | null }>> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(xlsxPath);
  const ws = wb.getWorksheet('TDSheet') ?? wb.worksheets[0];
  if (!ws) throw new Error('No worksheet');

  const bySku = new Map<string, SpecCols & { name: string | null }>();
  for (let r = 12; r <= (ws.rowCount || 0); r++) {
    const artRaw = cellText(ws.getCell(r, 2).value);
    if (!artRaw) continue;
    if (/品名|货号|артикул/i.test(artRaw) && artRaw.length < 40) continue;
    const sku = artRaw.split('\n')[0]!.trim();
    if (!sku) continue;
    const cols: SpecCols & { name: string | null } = { name: cellText(ws.getCell(r, 4).value) };
    for (let c = 5; c <= 50; c++) {
      cols[c] = cellText(ws.getCell(r, c).value);
    }
    bySku.set(sku.toUpperCase(), cols);
  }
  return bySku;
}

async function main() {
  const cwd = process.cwd();
  const defaultDir = fs.existsSync(path.join(cwd, 'products_to_add'))
    ? path.join(cwd, 'products_to_add')
    : path.join(cwd, '..', 'products_to_add');
  const sourceDir = path.resolve(arg('dir') ?? defaultDir);

  const xlsx = fs
    .readdirSync(sourceDir)
    .filter((f) => /\.xlsx$/i.test(f) && !f.startsWith('~$'))
    .map((f) => path.join(sourceDir, f))[0];
  if (!xlsx) throw new Error(`No xlsx in ${sourceDir}`);

  console.log(`\n=== Backfill specs ${DRY ? '(DRY RUN)' : '(APPLY)'} ===`);
  console.log(`xlsx: ${xlsx}`);

  const bySku = await parseExcel(xlsx);
  const products = await prisma.product.findMany({
    where: { brand: { slug: { in: ['falto', 'sihoo'] } } },
    select: {
      id: true,
      slug: true,
      name: true,
      technicalSpecs: true,
      additionalInfoHtml: true,
      variants: { select: { sku: true }, orderBy: { sortOrder: 'asc' } },
    },
    orderBy: { name: 'asc' },
  });
  console.log(`products: ${products.length}`);

  const report: Array<Record<string, string | number | boolean>> = [];
  let updated = 0;
  let skipped = 0;

  for (const p of products) {
    const skus = p.variants.map((v) => v.sku).filter((s): s is string => Boolean(s));
    let cols: (SpecCols & { name: string | null }) | null = null;
    let usedSku: string | null = null;
    for (const sku of skus) {
      const hit = bySku.get(sku.toUpperCase());
      if (hit) {
        cols = hit;
        usedSku = sku;
        break;
      }
    }
    if (!cols || !usedSku) {
      console.log(`SKIP ${p.slug}: no excel row for SKUs ${skus.join(', ')}`);
      skipped += 1;
      report.push({ slug: p.slug, status: 'no-excel' });
      continue;
    }

    const technicalSpecs = buildTechnicalSpecs(cols);
    const additionalInfoHtml = buildAdditionalInfoHtml(cols);

    if (!technicalSpecs && !additionalInfoHtml) {
      console.log(`SKIP ${p.slug}: empty built specs`);
      skipped += 1;
      report.push({ slug: p.slug, status: 'empty' });
      continue;
    }

    console.log(
      `${DRY ? '[dry] ' : ''}${p.slug} ← ${usedSku} specs=${technicalSpecs.length}c features=${additionalInfoHtml ? 'yes' : 'no'}`,
    );
    if (!DRY) {
      await prisma.product.update({
        where: { id: p.id },
        data: {
          technicalSpecs: technicalSpecs || null,
          additionalInfoHtml: additionalInfoHtml,
        },
      });
    }
    updated += 1;
    report.push({
      slug: p.slug,
      status: DRY ? 'dry-ok' : 'updated',
      sku: usedSku,
      specsLen: technicalSpecs.length,
      hasFeatures: Boolean(additionalInfoHtml),
    });
  }

  const outDir = path.join(sourceDir, '_report');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, DRY ? 'backfill-specs-dry.json' : 'backfill-specs-result.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify({ at: new Date().toISOString(), dry: DRY, updated, skipped, report }, null, 2),
    'utf8',
  );

  // preview first product specs
  const first = report.find((r) => r.status === 'dry-ok' || r.status === 'updated');
  if (first && typeof first.sku === 'string') {
    const cols = bySku.get(first.sku.toUpperCase())!;
    console.log('\n--- PREVIEW technicalSpecs ---\n');
    console.log(buildTechnicalSpecs(cols));
    console.log('\n--- PREVIEW additionalInfoHtml ---\n');
    console.log(buildAdditionalInfoHtml(cols));
  }

  console.log(`\n=== DONE updated=${updated} skipped=${skipped} ===`);
  console.log(`report: ${outPath}`);
  if (DRY) console.log(`Apply: npm run catalog:backfill-products-to-add-specs -- --apply`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
