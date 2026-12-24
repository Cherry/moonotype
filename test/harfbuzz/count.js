/** Makes a copy of HarfBuzz's source count what each lookup costs: node count.js <src> */
import fs from 'node:fs';
import path from 'node:path';

const src = process.argv[2];

function edit(file, change) {
	const target = path.join(src, file);
	const before = fs.readFileSync(target, 'utf8');
	const after = change(before);
	if (after === before) {
		throw new Error(`${file} is not as expected`);
	}
	fs.writeFileSync(target, after);
}

const recurse = '    bool ret = recurse_func (this, sub_lookup_index);';
edit('hb-ot-layout-gsubgpos.hh', text => text.replace(recurse, () => `    int mt_before = buffer->max_ops, mt_saved = mt_child; mt_child = 0;
${recurse}
    {
      int spent = mt_before - buffer->max_ops + 1;
      mt_self[sub_lookup_index] += spent - mt_child;
      mt_calls[sub_lookup_index]++;
      mt_total[sub_lookup_index] += spent;
      mt_child = mt_saved + spent;
    }`));
edit('hb-buffer.cc', text => text
	.replace(/(hb_buffer_t::enter \(\)\n\{[\s\S]*?\n)\}/, (_, body) => `${body}  mt_ops_start = max_ops;\n}`)
	.replace(/hb_buffer_t::leave \(\)\n\{\n/, start => `${start}  mt_ops_left = max_ops;\n`));
