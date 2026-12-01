// Petit PDF texte construit à la main (tests uniquement) : une ou plusieurs pages, police Helvetica
// standard (WinAnsi : « é » = \351), une ligne = [libellé, valeur] placée en deux colonnes à la même
// hauteur, comme les reçus PDF des opérateurs. Options pour fabriquer des PDF « piégés ».
const latin1 = (s) => String(s).replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, (c) => {
  const code = c.charCodeAt(0);
  return code < 256 ? `\\${code.toString(8).padStart(3, "0")}` : "?";
});

// lines : tableau de [gauche, droite?] ; pages : tableau de lines (une entrée par page).
function makePdf(pages, { encrypt = false, javascript = null, title = "Reçu de transaction", noText = false } = {}) {
  const objects = [];
  const add = (body) => { objects.push(body); return objects.length; };
  const catalog = add(null);
  const pagesObj = add(null);
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const kids = [];
  for (const lines of pages) {
    let content;
    if (noText) content = "0.2 0.2 0.2 rg 50 500 300 200 re f"; // « scan » : un dessin, aucun texte
    else {
      const ops = [];
      let y = 760;
      for (const [left, right] of lines) {
        ops.push(`BT /F1 11 Tf 60 ${y} Td (${latin1(left)}) Tj ET`);
        if (right !== undefined) ops.push(`BT /F1 11 Tf 420 ${y - 3} Td (${latin1(right)}) Tj ET`);
        y -= 26;
      }
      content = ops.join("\n");
    }
    const stream = add(`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${stream} 0 R >>`));
  }
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let openAction = "";
  if (javascript) {
    const js = add(`<< /S /JavaScript /JS (${latin1(javascript)}) >>`);
    openAction = ` /OpenAction ${js} 0 R /Names << /JavaScript << /Names [(x) ${js} 0 R] >> >>`;
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R${openAction} >>`;
  const info = add(`<< /Title (${latin1(title)}) /Producer (ISD tests) >>`);
  let encryptRef = "";
  if (encrypt) {
    const enc = add("<< /Filter /Standard /V 1 /R 2 /O (0123456789abcdef0123456789abcdef) /U (0123456789abcdef0123456789abcdef) /P -4 >>");
    encryptRef = ` /Encrypt ${enc} 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>]`;
  }
  let out = "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R${encryptRef} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

module.exports = { makePdf };
