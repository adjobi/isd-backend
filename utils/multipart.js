// Lecture minimale d'un corps multipart/form-data déjà lu en mémoire (express.raw, taille bornée) :
// un fichier par champ et de courts champs texte. Aucune dépendance, rien n'est écrit sur le disque.
const MAX_PARTS = 6;
const MAX_FIELD_BYTES = 200;

function boundaryOf(contentType) {
  const m = /boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/i.exec(String(contentType || ""));
  return m ? m[1] || m[2] : null;
}

// { files: { nom: { buf, filename, contentType } }, fields: { nom: texte } } ou null (corps invalide).
function parseMultipart(body, contentType) {
  const boundary = boundaryOf(contentType);
  if (!boundary || !Buffer.isBuffer(body)) return null;
  const delimiter = Buffer.from(`--${boundary}`);
  // Sans prototype : un champ nommé « __proto__ » ou « constructor » reste une simple clé.
  const files = Object.create(null);
  const fields = Object.create(null);
  let pos = body.indexOf(delimiter);
  if (pos < 0) return null;
  let parts = 0;
  while (pos >= 0) {
    pos += delimiter.length;
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break; // délimiteur final « --boundary-- »
    // Après un délimiteur : CRLF obligatoire (sinon le « délimiteur » n'en est pas un).
    if (body[pos] !== 0x0d || body[pos + 1] !== 0x0a) return null;
    pos += 2;
    const headerEnd = body.indexOf("\r\n\r\n", pos);
    if (headerEnd < 0) return null;
    const next = body.indexOf(Buffer.concat([Buffer.from("\r\n"), delimiter]), headerEnd + 4);
    if (next < 0) return null;
    parts += 1;
    if (parts > MAX_PARTS) return null;
    const headers = body.toString("utf8", pos, headerEnd);
    const content = body.subarray(headerEnd + 4, next);
    const disposition = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headers);
    const name = disposition && /\bname="([^"]{1,50})"/i.exec(disposition[1]);
    if (name) {
      const filename = /\bfilename="([^"]{0,200})"/i.exec(disposition[1]);
      if (filename) {
        const type = /content-type:\s*([^\r\n;]+)/i.exec(headers);
        files[name[1]] = { buf: Buffer.from(content), filename: filename[1], contentType: type ? type[1].trim().toLowerCase() : "" };
      } else if (content.length <= MAX_FIELD_BYTES) {
        fields[name[1]] = content.toString("utf8");
      }
    }
    pos = next + 2;
  }
  return { files, fields };
}

module.exports = { parseMultipart, boundaryOf };
