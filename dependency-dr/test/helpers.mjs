// Builders the tests share.

// A tar archive from [path, content, typeflag] entries.
export function tar(files) {
  const blocks = [];
  for (const [path, content = "", type = "0", extra = {}] of files) {
    const data = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(path.slice(0, 100), 0);
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(type, 156);
    if (extra.linkname) h.write(extra.linkname, 157);
    h.write("ustar\0" + "00", 257);
    if (extra.prefix) h.write(extra.prefix, 345);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

export const pax = (records) => Object.entries(records).map(([k, v]) => { const body = ` ${k}=${v}\n`; let len = body.length + 1; while (String(len).length + body.length !== len) len = String(len).length + body.length; return `${len}${body}`; }).join("");
