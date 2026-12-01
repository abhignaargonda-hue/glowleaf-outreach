import ExcelJS from "exceljs";
import fs from "fs";
for (const f of fs.readdirSync(process.argv[2]).sort()) {
  console.log("=== " + f);
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.readFile(process.argv[2] + "/" + f); } catch (e) { console.log("  LOAD ERROR:", e.message); continue; }
  wb.eachSheet((ws) => {
    console.log("  [" + ws.name + "]");
    ws.eachRow({ includeEmpty: true }, (row, n) => console.log("   ", n, JSON.stringify(row.values.slice(1))));
  });
}
