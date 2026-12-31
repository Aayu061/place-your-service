import { Request, Response, NextFunction } from 'express';
import { createXlsxExport, ExportKind } from '../services/export.service.js';
import { withDbTimeout } from '../utils/fetchWithTimeout.js';
import { getIstTodayIso } from '../utils/date.js';

export async function exportWorkbook(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const kind = req.params.kind as ExportKind;
    const buffer = await withDbTimeout(60_000, () => createXlsxExport(kind, req.query as any));
    const filename = `pys-${kind}-${getIstTodayIso()}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.byteLength);
    res.status(200).send(buffer);
  } catch (err) { next(err); }
}
