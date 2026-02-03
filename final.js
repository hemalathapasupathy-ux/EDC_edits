const { chromium } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { DOMParser } = require('@xmldom/xmldom');

/* -------------------- NORMALIZE -------------------- */
const normalize = (text = '') =>
  text.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();

/* -------------------- ELSEVIER DTD MAP -------------------- */
const ELSEVIER_DTD = {
  'article-title': { container: 'ce:title' },
  'section-title': { container: 'ce:section-title' },
  'paragraph': { container: 'ce:para' },
  'figure-caption': { container: 'ce:caption' },
  'table-caption': { container: 'ce:caption' },
  'math': { container: 'ce:formula' },
  'reference': { container: 'ce:bib-reference' },
  'affiliation': { container: 'ce:affiliation' },
  'citation': { container: 'ce:cross-ref' }
};

/* -------------------- FORMAT TAGS -------------------- */
const FORMAT_TAGS = {
  italic: 'ce:italic',
  bold: 'ce:bold',
  underline: 'ce:underline',
  sup: 'ce:sup',
  sub: 'ce:sub'
};

/* -------------------- DIR -------------------- */
const DOWNLOAD_DIR = path.join(process.cwd(), 'downloads');
if (!fs.existsSync(DOWNLOAD_DIR)) fs.mkdirSync(DOWNLOAD_DIR);

/* -------------------- UI EDIT EXTRACTION -------------------- */
async function extractEdits(page) {
  return await page.evaluate(() => {

    let editCounter = 1;

    const getContext = (el, range = 30) => {
    const paragraph = el.closest('p, li, div');

    if (!paragraph) {
      return {
        beforeContext: '',
        afterContext: '',
        fullParagraph: normalize(el.textContent || ''),
        startOffset: -1,
        endOffset: -1
      };
    }

    const fullText = normalize(paragraph.innerText || '');
    const editText = normalize(el.textContent || '');

    const rangeObj = document.createRange();
    rangeObj.selectNodeContents(paragraph);
    rangeObj.setEndBefore(el);

    const start = normalize(rangeObj.toString()).length;


    if (start === -1) {
      return {
        beforeContext: '',
        afterContext: '',
        fullParagraph: fullText,
        startOffset: -1,
        endOffset: -1
      };
    }

    const end = start + editText.length;

    return {
      beforeContext: fullText.slice(Math.max(0, start - range), start),
      afterContext: fullText.slice(end, end + range),
      fullParagraph: fullText,
      startOffset: start,
      endOffset: end
    };
  };

    const normalize = t => t.replace(/\s+/g, ' ').trim();
    const edits = [];
    const seenElements = new WeakSet();

    const getSection = el => {
      const sectionTitle = el
        .closest('[data-node-type="section"]')
        ?.querySelector('[data-node-type="sectiontitle"]');

      return sectionTitle?.innerText?.trim() || 'UNKNOWN';
    };


    const getSemanticNode = el => {
      const IGNORE = new Set([
        'insert',
        'delete',
        'format-change',
        'inner-label',
        'label',
        'inline',
        'text',
        'sup',
        'sub'
      ]);

      let cur = el.parentElement;

      while (cur) {
        const t = cur.getAttribute?.('data-node-type');
        if (t && !IGNORE.has(t)) return t;
        cur = cur.parentElement;
      }

      return 'UNKNOWN';
    };

    const getNodeType = el =>
      el.closest('[data-node-type]')?.getAttribute('data-node-type') || 'UNKNOWN';

    const getDomPath = el => {
      let path = '';
      while (el && el.nodeType === 1) {
        path = el.tagName.toLowerCase() + '>' + path;
        el = el.parentElement;
      }
      return path;
    };

    const push = (obj, el) => {
      // Deduplicate ONLY if the SAME DOM ELEMENT is encountered again
      if (seenElements.has(el)) return;

      seenElements.add(el);
      obj.editId = editCounter++;
      edits.push(obj);
    };


    /* 🔥 ONE SINGLE QUERY — UI ORDER PRESERVED 🔥 */
    const allCandidates = document.querySelectorAll(
      `
      ce-insert, ins, insert,
      ce-delete, del, delete,
      [data-status="inserted"],
      [data-status="updated"],
      [data-status="deleted"],
      span[data-node-type="format-change"],
      span[data-node-type="cite"]
      `
    );

    const getFormatTypes = el => {
      const types = new Set();
      let cur = el;

      while (cur && cur.nodeType === 1) {
        const t = cur.getAttribute?.('data-format-type');
          if (t) {
            t.split(/\s+/).forEach(v => types.add(v));
          }
        cur = cur.parentElement;
      }

      return [...types];
    };

    const getCitationMeta = el => ({
      refId: el.getAttribute('data-ref-id'),
      citationType: el.getAttribute('data-citation-type'),
      value: el.getAttribute('data-value'),
      text: normalize(el.textContent || '')
    });

    allCandidates.forEach(el => {
      let editType = '';
      let text = '';

      if (el.matches('ce-insert, ins, insert')) {
        editType = 'Inserted';
        text = normalize(el.textContent || '');
      }
      else if (el.matches('ce-delete, del, delete')) {
        editType = 'Deleted';
        text = normalize(el.textContent || '');
      }
      else if (el.matches('[data-status="inserted"]')) {
        if (el.querySelector('ce-insert, ce-delete, ins, del')) return;
        editType = 'Inserted';
        text = normalize(el.textContent || '');
      }
      else if (el.matches('[data-status="updated"]')) {
        if (el.querySelector('ce-insert, ce-delete, ins, del')) return;
        editType = 'Updated';
        text = normalize(el.textContent || '');
      }
      else if (el.matches('[data-status="deleted"]')) {
        if (el.querySelector('ce-insert, ce-delete, ins, del')) return;
        editType = 'Deleted';
        text = normalize(el.textContent || '');
      }
      else if (el.matches('span[data-node-type="cite"]')) {
        const status = el.getAttribute('data-status');

        if (status === 'no-change') return;

        editType =
          status === 'inserted' ? 'Inserted' :
          status === 'deleted'  ? 'Deleted'  :
          'Updated';

        text = normalize(el.textContent || '');
      }
      else if (el.matches('span[data-node-type="format-change"]')) {
        editType = 'Formatted';
        text = normalize(el.textContent || '');
      }

      if (!text) return;

      const context = getContext(el);

      const formatTypes =
        editType === 'Formatted'
          ? getFormatTypes(el)
          : [];


      push({
        nodeType: getNodeType(el),
        semanticNode: getSemanticNode(el),
        editType,
        text,
        section: getSection(el),
        citations: 
          el.matches('[data-node-type="cite"]')
            ? [getCitationMeta(el)]
            : [],
        domPath: getDomPath(el),

        beforeContext: context.beforeContext,
        afterContext: context.afterContext,
        fullParagraph: context.fullParagraph,
        startOffset: context.startOffset,
        endOffset: context.endOffset,

        formatTypes
      }, el);


    });

    return edits;
  });
}

/* -------------------- XML FETCH -------------------- */
async function fetchXML(page, url) {
  const res = await page.request.get(url, { timeout: 60000 });
  if (!res.ok()) throw new Error(`XML fetch failed: ${res.status()}`);
  const xml = await res.text();
  const file = path.join(DOWNLOAD_DIR, 'main.xml');
  fs.writeFileSync(file, xml, 'utf8');
  return file;
}

/* -------------------- AUTO-DETECT SEMANTIC FROM XML -------------------- */
function detectXMLNode(doc, checkedText) {
  const text = normalize(checkedText);

  for (const [semantic, rule] of Object.entries(ELSEVIER_DTD)) {
    const nodes = Array.from(doc.getElementsByTagName(rule.container));
    if (nodes.some(n => normalize(n.textContent).includes(text))) {
      return semantic;
    }
  }
  return 'UNKNOWN';
}

/* -------------------- XML VALIDATION -------------------- */
function validateXML(edits, xmlPath) {
  const xmlRaw = fs.readFileSync(xmlPath, 'utf8');

  const doc = new DOMParser({
    errorHandler: { warning: () => {}, error: () => {}, fatalError: e => console.error(e) }
  }).parseFromString(xmlRaw, 'text/xml');

  return edits.map(edit => {
    const checkedText = normalize(edit.text);
    const detectedSemantic = detectXMLNode(doc, checkedText);
    const mapping = ELSEVIER_DTD[detectedSemantic];

    if (!mapping) {
      return { editId: edit.editId, status: 'FAIL', reason: 'No XML container found', checkedText };
    }

    const containers = Array.from(doc.getElementsByTagName(mapping.container));
    const matchedNode = containers.find(c =>
      normalize(c.textContent).includes(checkedText)
    );

    if (edit.editType === 'Inserted') {
      return result(edit, matchedNode, 'Inserted text');
    }

    if (edit.editType === 'Deleted') {
      return matchedNode
        ? result(edit, matchedNode, 'Deleted text present', 'FAIL')
        : result(edit, null, 'Text correctly deleted');
    }

    if (edit.editType === 'Formatted') {
      if (detectedSemantic === 'citation') {
        const ok = containers.some(c =>
          Array.from(c.getElementsByTagName('ce:cross-ref'))
            .some(n => normalize(n.textContent).includes(checkedText))
        );
        return ok
          ? result(edit, null, 'Citation inside ce:cross-ref')
          : result(edit, null, 'Citation not inside ce:cross-ref', 'FAIL');
      }

      let ok = true;
      for (const f of edit.formatTypes) {
        const tag = FORMAT_TAGS[f];
        if (!tag) continue;
        const found = containers.some(c =>
          Array.from(c.getElementsByTagName(tag))
            .some(n => normalize(n.textContent).includes(checkedText))
        );
        if (!found) ok = false;
      }

      return ok
        ? result(edit, matchedNode, 'Formatting preserved')
        : result(edit, matchedNode, 'Formatting missing', 'FAIL');
    }

    return result(edit, null, 'Unhandled edit type', 'FAIL');
  });
}

function result(edit, node, reason, status = 'PASS') {
  return {
    editId: edit.editId,
    editType: edit.editType,
    uiSemantic: edit.semanticNode,
    detectedSemantic: edit.detectedSemantic,
    checkedText: normalize(edit.text),
    status,
    reason,
    matchedXmlSnippet: node ? normalize(node.textContent).slice(0, 300) : null
  };
}

/* -------------------- MAIN -------------------- */
(async () => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const browser = await chromium.launch({ headless: false });
  const page = await browser.newPage();

  rl.question('Enter Editor UI URL: ', async uiUrl => {
    await page.goto(uiUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(5000);

    const edits = await extractEdits(page);
    fs.writeFileSync('editor_edits.json', JSON.stringify(edits, null, 2));

    rl.question('Enter OUT XML URL: ', async xmlUrl => {
      const xmlPath = await fetchXML(page, xmlUrl);
      const report = validateXML(edits, xmlPath);
      fs.writeFileSync('xml_validation_report.json', JSON.stringify(report, null, 2));

      await browser.close();
      rl.close();
    });
  });
})();
