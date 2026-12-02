#!/usr/bin/env python3
"""司法試験・予備試験（論文式）の問題・出題趣旨・採点実感を、法務省のPDFから
科目ごとの文のデータ（data/exam/*.json）に変換する。

使い方（リポジトリの一番上で）:
  python3 tools/exam-fetch/build.py <PDFを置くフォルダ>

- 取得する資料の一覧は tools/exam-fetch/sources.json（年度ごとのページから手で集めたURL）。
  新しい年度が出たら、法務省の「司法試験の結果について」「司法試験予備試験の結果について」
  （予備試験の問題は「司法試験予備試験の実施について」側）の年度ページからPDFのURLを足す。
- PDFが手元に無ければ取得する（2秒ずつ間を空け、正直に名乗る。取得済みは再取得しない）。
- 文の抜き出しには poppler の pdftotext（-layout）を使う。日本語のPDFの一部は
  poppler-data（Adobe-Japan1 の対応表）が無いと文が取れない（apt-get install poppler-data）。
- 罫線で囲んだ表（v34.6〜）は pdfplumber で罫線からマスを読み、マスごとに分けて保存する
  （pip install pdfplumber）。表の文は段落（paras）にマスごとに入れ（左上から行ごと）、
  どの段落からどの段落までが表のマスかを tables に持つ。表ではない図（土地の位置関係など）が
  表として拾われるときは、TABLE_SKIP に書いて外す。
- 出典：法務省ウェブサイト。公共データ利用規約（PDL1.0）に従い、各資料に元のページのURLを
  持たせ、アプリ側で「法務省ウェブサイト（URL）を加工して作成」と表示する。
"""
import hashlib, json, os, re, subprocess, sys, time, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SOURCES = os.path.join(ROOT, 'tools', 'exam-fetch', 'sources.json')
OUT_DIR = os.path.join(ROOT, 'data', 'exam')
USER_AGENT = 'exam-pdf-fetcher/1.0'

EXAM_LABEL = {'shiho': '司法試験', 'yobi': '予備試験'}
KIND_LABEL = {'mondai': '問題', 'shushi': '出題趣旨', 'jikkan': '採点実感'}
# アプリの年度×科目の表（js/past-exam.js の PAST_EXAM_MATRIX_SUBJECTS）と同じ10科目
SUBJECTS = ['憲法', '行政法', '民法', '商法', '民事訴訟法', '刑法', '刑事訴訟法', '労働法',
            '実務基礎民事', '実務基礎刑事']
# 司法試験：系ごとの第N問 → 科目
SHIHO_QUESTION = {
    ('公法系科目', 1): '憲法', ('公法系科目', 2): '行政法',
    ('民事系科目', 1): '民法', ('民事系科目', 2): '商法', ('民事系科目', 3): '民事訴訟法',
    ('刑事系科目', 1): '刑法', ('刑事系科目', 2): '刑事訴訟法',
}
# ［　］見出しの科目名（空白を除いたもの）→ 科目。None は「ここで前の科目が終わる」だけの見出し
BRACKET_SUBJECT = {
    '憲法': '憲法', '行政法': '行政法', '民法': '民法', '商法': '商法', '民事訴訟法': '民事訴訟法',
    '刑法': '刑法', '刑事訴訟法': '刑事訴訟法', '労働法': '労働法',
    '民事': '実務基礎民事', '刑事': '実務基礎刑事',
    '法律実務基礎科目（民事）': '実務基礎民事', '法律実務基礎科目（刑事）': '実務基礎刑事',
    '倒産法': None, '租税法': None, '経済法': None, '知的財産法': None, '環境法': None,
    '国際関係法（公法系）': None, '国際関係法（私法系）': None, '一般教養科目': None,
}

ZEN_DIGITS = str.maketrans('０１２３４５６７８９', '0123456789')


def nospace(s):
    return re.sub(r'[\s　]+', '', s)


def to_int(s):
    return int(s.translate(ZEN_DIGITS))


def fetch(url, dest):
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        return
    time.sleep(2)
    req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as r:
        data = r.read()
    with open(dest, 'wb') as f:
        f.write(data)


WORD_RE = re.compile(r'<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">(.*?)</word>', re.S)


def unescape(t):
    return (t.replace('&lt;', '<').replace('&gt;', '>').replace('&quot;', '"')
             .replace('&apos;', "'").replace('&amp;', '&'))


def median(xs):
    xs = sorted(xs)
    return xs[len(xs) // 2]


# 罫線の表として読まない（図として描かれている）もの：PDFのファイル名 → ページ番号（1から）
TABLE_SKIP = {
    '001326057.pdf': {5},   # 司法試験 令和2年 民事系：甲土地・丙土地・丁土地の位置関係の図
    '001358663.pdf': {26},  # 予備試験 令和3年 出題趣旨：部屋の見取り図
}
# 表のマスの段落の印（to_paragraphs で1つの段落として通し、main で表に戻す）
TABLE_MARK = '\x00TABLE'


def cluster(vals, tol=1.5):
    """近い座標（罫線の太さのぶれ）を1つにまとめて、並べた代表値を返す"""
    out = []
    for v in sorted(vals):
        if out and v - out[-1] <= tol:
            continue
        out.append(v)
    return out


def nearest(grid, v):
    return min(range(len(grid)), key=lambda i: abs(grid[i] - v))


def join_cell_lines(lines, right, em):
    """マスの中の行（(文, 行の右端のx)）を、マスの文にする。
    右端（マスの右の罫線）近くまで来ている行は、折り返しなので次の行とそのままつなぐ。
    途中で終わっている行は、文の改行（「Ｗ「…」」「乙「…」」の話し手の変わり目・項目の区切り）なので \n を入れる。"""
    out = ''
    for i, (text, x1) in enumerate(lines):
        out += text
        if i < len(lines) - 1:
            out += '' if x1 >= right - em * 1.6 else '\n'
    return out


def page_tables(plumber_page, skip):
    """ページの罫線の表を読む。[{'bbox', 'nrows', 'ncols', 'cells': [(r, c, rs, cs, 文)]}]"""
    if skip:
        return []
    out = []
    chars = [ch for ch in plumber_page.chars if ch.get('text', '').strip()]
    for t in plumber_page.find_tables():
        cells = [c for c in t.cells if c]
        xs = cluster([c[0] for c in cells] + [c[2] for c in cells])
        ys = cluster([c[1] for c in cells] + [c[3] for c in cells])
        if len(xs) < 3 or len(ys) < 3:
            continue  # 1行・1列だけの枠（囲み）は表にしない
        grid = []
        for (x0, top, x1, bottom) in cells:
            r0, r1 = nearest(ys, top), nearest(ys, bottom)
            c0, c1 = nearest(xs, x0), nearest(xs, x1)
            if r1 <= r0 or c1 <= c0:
                continue
            inside = [ch for ch in chars
                      if x0 <= (ch['x0'] + ch['x1']) / 2 <= x1 and top <= (ch['top'] + ch['bottom']) / 2 <= bottom]
            em = median([ch['bottom'] - ch['top'] for ch in inside]) if inside else 10.0
            inside.sort(key=lambda ch: (ch['top'], ch['x0']))
            rows = []
            for ch in inside:
                if rows and abs(ch['top'] - rows[-1][0]) < em * 0.4:
                    rows[-1][1].append(ch)
                else:
                    rows.append([ch['top'], [ch]])
            lines = []
            for _, cs in rows:
                cs.sort(key=lambda ch: ch['x0'])
                text, last = '', None
                for ch in cs:
                    gap = ch['x0'] - last if last is not None else 0
                    if gap > em * 0.3:
                        # ふつうの行と同じ：文字1つぶん空いていれば全角の空白、それより狭い・半角の英数字の後なら半角
                        text += '　' if gap > em * 0.7 and ord(text[-1]) > 0x7F else ' '
                    text += ch['text']
                    last = ch['x1']
                lines.append((text, cs[-1]['x1']))
            grid.append((r0, c0, r1 - r0, c1 - c0, join_cell_lines(lines, x1, em)))
        if not grid:
            continue
        # 1つのマスが表の全体を囲む（契約書の枠の中に押印の欄がある、など）なら、表ではなく囲みの書面
        if any(g[2] == len(ys) - 1 and g[3] == len(xs) - 1 for g in grid):
            continue
        grid.sort(key=lambda g: (g[0], g[1]))
        out.append({'bbox': t.bbox, 'nrows': len(ys) - 1, 'ncols': len(xs) - 1, 'cells': grid})
    return out


def open_plumber(path):
    try:
        import pdfplumber
    except ImportError:
        sys.exit('pdfplumber が必要です（表をマスごとに読むため）：pip install pdfplumber')
    return pdfplumber.open(path)


def pdf_lines(path, tables=None):
    """PDFの文を、見た目の1行ずつの文字列にして返す。
    pdftotext -layout は、行の途中の「 」【 などの前後を別々の行として抜き出すことがあり
    （例：「…見せながら、」「あ」／「んた、これ好きでしょ。」「」などと…」）、そこで段落が切れていた。
    そこで座標つき（-bbox-layout）で語を取り、同じ高さ（y）の語を左から順につないで1行にする。
    行頭の字下げは、半角1字ぶん（文字の高さの半分）を単位にした空白の数で表す。
    ページの変わり目と、行の間隔が広く空いたところ（段落の間）には空行を入れる。
    tables（リスト）を渡すと、罫線の表を読んで tables に足し、表の文の代わりに
    「TABLE_MARK + 番号」の1行を、表のあった位置に置く。"""
    out = subprocess.run(['pdftotext', '-bbox-layout', path, '-'], capture_output=True)
    xml = out.stdout.decode('utf-8', 'replace')
    lines = []
    plumber = open_plumber(path) if tables is not None else None
    skip = TABLE_SKIP.get(os.path.basename(path), set())
    for pno, page in enumerate(xml.split('<page ')[1:]):
        words = [(float(m.group(1)), float(m.group(2)), float(m.group(3)), float(m.group(4)), unescape(m.group(5)))
                 for m in WORD_RE.finditer(page)]
        ptables = []
        if plumber is not None and pno < len(plumber.pages):
            ptables = page_tables(plumber.pages[pno], (pno + 1) in skip)
        marks = []
        for t in ptables:
            x0, top, x1, bottom = t['bbox']
            # 表の中の語は、ふつうの行に入れない（マスごとに読んだ文を使う）
            words = [w for w in words
                     if not (x0 - 1 <= (w[0] + w[2]) / 2 <= x1 + 1 and top - 1 <= (w[1] + w[3]) / 2 <= bottom + 1)]
            t['page'] = pno
            marks.append((top, TABLE_MARK + str(len(tables))))
            tables.append(t)
        if not words:
            for _, m in marks:
                lines += ['', m, '']
            lines.append('')
            continue
        em = median([w[3] - w[1] for w in words]) or 10.0
        cell = em / 2.0
        words.sort(key=lambda w: (w[1], w[0]))
        rows = []
        for w in words:
            # 同じ高さ（文字の高さの4割以内）なら同じ行。行の中では左から順
            if rows and abs(w[1] - rows[-1][0]) < em * 0.4:
                rows[-1][1].append(w)
            else:
                rows.append([w[1], [w]])
        pitches = [rows[i + 1][0] - rows[i][0] for i in range(len(rows) - 1)]
        pitch = median(pitches) if pitches else em * 1.5
        prev_y = None
        marks.sort()
        for y, ws in rows:
            while marks and marks[0][0] <= y:
                # 表のあった位置（表の上の端より下にある最初の行の前）
                lines += ['', marks.pop(0)[1], '']
                prev_y = None
            ws.sort(key=lambda w: w[0])
            text = ''
            last_x = None
            for w in ws:
                if last_x is not None and w[0] - last_x > em * 0.3:
                    # 文字1つぶん（番号・○のあとの字下げなど）なら全角の空白、それより狭ければ半角
                    text += '　' if w[0] - last_x > em * 0.7 else ' '
                text += w[4]
                last_x = max(last_x, w[2]) if last_x is not None else w[2]
            s = text.strip()
            if prev_y is not None and y - prev_y > pitch * 1.25:
                lines.append('')
            prev_y = y
            # ページ番号（「- 1 -」「－１－」）と、ページごとに入る問題集の見出し
            if re.fullmatch(r'[-－‐]?\s*[0-9０-９]+\s*[-－‐]|[-－‐]\s*[0-9０-９]+', s):
                continue
            if re.fullmatch(r'[0-9０-９]+', s):
                continue
            if re.fullmatch(r'論文式試験問題集［[^］]*］', s):
                continue
            lines.append(' ' * int(round(ws[0][0] / cell)) + s)
        for _, m in marks:
            lines += ['', m, '']
        lines.append('')
    if plumber is not None:
        plumber.close()
    return lines


def disp_width(s):
    w = 0
    for ch in s:
        w += 2 if ord(ch) > 0x2E7F else 1
    return w


def indent_of(l):
    n = 0
    for ch in l:
        if ch == ' ':
            n += 1
        elif ch == '　':
            n += 2
        else:
            break
    return n


# 前の行が文の終わりで切れていて、行頭がこれなら、新しい段落（見出し・箇条書き）にする
NEW_PARA = re.compile(
    r'^(〔|【|［|\[|（出題の趣旨）|（趣旨）|・|○|●|◯|※|'
    r'[0-9０-９]+[\s　．.、)）]|[⑴-⒇①-⑳]|[(（][0-9０-９ア-ンa-zａ-ｚⅰ-ⅹ]+[)）]|'
    r'[ア-ン][\s　．.、)）]|[一二三四五六七八九十]+[\s　]|第[0-9０-９一二三四五六七八九十]+[\s　]|'
    r'[Ａ-Ｚ甲乙丙丁][０-９]*[：:])')  # 最後は対話形式の話者（「Ｐ：」「Ｌ１：」）
SENTENCE_END = re.compile(r'[。」）)：:】〕］]$')
# 行頭がこれなら、前の行の続き（助詞・語尾で始まる段落はないので、前の行が右端まで届いていなくても続きにする。
# 例：「…転倒させる暴行を加え」「たものである。」。見出し・箇条書きの項目と区別するため、前の段落が短いときは使わない）
FRAGMENT_START = re.compile(
    r'^(が|を|は|に|も|で|と|の|や|か|て|から|まで|より|ため|ており|ている|ていた|いる|いた|います|いま|'
    r'たもの|たこと|たが|た。|た、|った|する(?!と)|され|させ|して|しな|し、|し。)')
FRAGMENT_MIN_LEN = 8
# 行頭にあれば、前の行の続き（PDF上は同じ行なのに、ぶら下げの閉じ括弧などが別の行として抜き出される）
CLOSING_HEAD = re.compile(r'^[）」』】〕］〉》、。，．,.)\]]')
# 行末にあれば、文の途中（読点で段落は終わらない）
COMMA_END = re.compile(r'[、，,]$')


def right_edge(l):
    return indent_of(l) + disp_width(l.strip())


def to_paragraphs(lines):
    """pdftotext -layout の行を段落にまとめる。
    行の右端がほぼ一杯まで来ていれば次の行に続く（日本語なので空白なしでつなぐ）。
    - 短い行の次は新しい段落。
    - 前の行が文の終わり（。など）で、行頭が見出し・番号・○なら新しい段落。
    - 2行目から下げる書き方（「○ …」「甲：…」のぶら下げ）は続きとみなす。
      3行目以降で2行目より深く下がった行は、字下げした新しい段落の1行目とみなす。
    - 前の行が文の終わりで、段落の1行目より浅く始まる行は新しい段落。
    - 1行の幅が少し狭いページもあるので、文の途中で終わる長めの行は続きとみなす。
    - 空行（ページの変わり目）をはさんでも、文の途中なら続きとみなす。"""
    body = [l for l in lines if l.strip()]
    if not body:
        return []
    edges = sorted(right_edge(l) for l in body)
    full = edges[int(len(edges) * 0.9)] if len(edges) > 3 else edges[-1]
    paras = []
    cur = None
    prev_full = False
    prev_end = True
    prev_comma = False
    gap = False
    cont_indent = None  # 段落の2行目の字下げ（まだ1行だけなら None）
    first_indent = 0
    for l in lines:
        s = l.strip()
        if not s:
            # 空行（ページの変わり目・行の間隔が広いところ）。すぐには段落を閉じず、次の行を見て決める
            gap = True
            continue
        if s.startswith(TABLE_MARK):
            # 表の印は、前の段落を閉じて1つの段落として置く（表の前後で文はつながない）
            if cur is not None:
                paras.append(cur)
            paras.append(s)
            cur = None
            prev_full = False
            prev_end = True
            prev_comma = False
            gap = False
            cont_indent = None
            continue
        if gap:
            gap = False
            # 前の行が文の途中で一杯まで来ていれば、ページをまたいで続く文なので段落を閉じない。
            # 次の行が助詞・語尾で始まるときも続き
            frag = (cur is not None and not prev_end and len(cur) >= FRAGMENT_MIN_LEN
                    and FRAGMENT_START.match(s) and not NEW_PARA.match(s))
            if cur is not None and not (not prev_end and (prev_full or prev_comma)) and not frag:
                paras.append(cur)
                cur = None
                prev_full = False
                prev_end = True
                prev_comma = False
            elif frag and not (prev_full or prev_comma):
                prev_full = True  # 続きとして扱う（下の判定で段落を始めないように）
        ind = indent_of(l)
        s = re.sub(r'[ 　]{2,}', '　', s)
        if cur is not None and CLOSING_HEAD.match(s):
            # 「）であるかに」のように、閉じ括弧・句読点で始まる行は前の行の続き。
            # 行の長さは前の行のまま（この断片の長さで次の行を判断しない）
            cur += s
            prev_end = SENTENCE_END.search(s) is not None
            prev_comma = COMMA_END.search(s) is not None
            continue
        after_comma = cur is not None and prev_comma
        if after_comma:
            # 読点（、）で終わる行は文の途中。「この点は、」のあとに別の行として抜き出された
            # 続き（字下げが大きい・前の行が短い）も、同じ段落の続きにする
            starts_new = False
        elif cur is None or not prev_full:
            starts_new = not (cur is not None and not prev_end and len(cur) >= FRAGMENT_MIN_LEN
                              and FRAGMENT_START.match(s) and not NEW_PARA.match(s))
        elif prev_end and NEW_PARA.match(s):
            starts_new = True
        elif cont_indent is not None and ind > cont_indent + 1:
            starts_new = True
        elif prev_end and ind < first_indent - 1 and (cont_indent is None or ind < cont_indent - 1):
            starts_new = True
        else:
            starts_new = False
        if starts_new:
            if cur is not None:
                paras.append(cur)
            cur = s
            first_indent = ind
            cont_indent = None
        else:
            cur += s
            # 読点のあとに続けた行は、字下げの基準（段落の2行目）にしない
            # （別の行として抜き出された断片は、字下げが本来の2行目と違うことがあるため）
            if cont_indent is None and not after_comma:
                cont_indent = ind
        prev_end = SENTENCE_END.search(s) is not None
        prev_comma = COMMA_END.search(s) is not None
        # ページによって1行の幅が少し狭いことがあるので、文の途中で切れている長めの行も続きとみなす
        edge = right_edge(l)
        prev_full = edge >= full - 4 or (not prev_end and edge >= full * 0.75)
    if cur is not None:
        paras.append(cur)
    return [p for p in paras if p.strip()]


def split_by(lines, is_head):
    """is_head(line) が値を返した行で区切り、[(値, 区切り行以降の行)] を返す"""
    out = []
    cur = None
    for l in lines:
        h = is_head(l)
        if h is not None:
            cur = (h, [l])
            out.append(cur)
        elif cur is not None:
            cur[1].append(l)
    return out


def bracket_head(l):
    # 「［憲 法]」「[商 法]」「］(〔設問１〕…）」のように半角の括弧が混じる年度がある
    m = re.match(r'^\s*[［\[]([^］\]]{1,30})[］\]]\s*([(（].*[)）])?\s*$', l)
    if not m:
        return None
    name = nospace(m.group(1))
    if name in BRACKET_SUBJECT:
        return ('subj', BRACKET_SUBJECT[name])
    return None


def sections_shiho_mondai(group, lines):
    res = {}
    if group == '選択科目':
        for (_, subj), ls in split_by(lines, bracket_head):
            if subj == '労働法':
                res[subj] = ls
        return res
    def head(l):
        m = re.match(r'^\s*〔第([0-9０-９])問〕', l)
        return to_int(m.group(1)) if m else None
    for q, ls in split_by(lines, head):
        subj = SHIHO_QUESTION.get((group, q))
        if subj:
            # 次の問の前に入る「［民事系科目］」の行は落とす
            res[subj] = [l for l in ls if not re.fullmatch(r'\s*［[^］]*系科目］\s*', l)]
    return res


def sections_shiho_shushi(lines):
    res = {}
    group = [None]
    def head(l):
        s = nospace(l)
        m = re.fullmatch(r'【(公法系科目|民事系科目|刑事系科目|選択科目)】', s)
        if m:
            group[0] = m.group(1)
            return ('group', m.group(1))
        m = re.match(r'^\s*〔第([0-9０-９])問〕\s*$', l)
        if m and group[0] != '選択科目':
            return ('q', SHIHO_QUESTION.get((group[0], to_int(m.group(1)))))
        b = bracket_head(l)
        if b and group[0] == '選択科目':
            return b
        return None
    for (_, subj), ls in split_by(lines, head):
        if subj:
            res[subj] = ls
    return res


def sections_shiho_jikkan(group, lines):
    res = {}
    def head(l):
        m = re.match(r'^\s*令和.{1,2}年司法試験の採点実感（(.+)）\s*$', l)
        if not m:
            return None
        t = nospace(m.group(1))
        m2 = re.fullmatch(r'(公法系科目|民事系科目|刑事系科目)第([0-9０-９])問', t)
        if m2:
            return ('q', SHIHO_QUESTION.get((m2.group(1), to_int(m2.group(2)))))
        # 対象外の科目（環境法など）の見出しも「前の科目の終わり」として区切る
        return ('subj', BRACKET_SUBJECT.get(t))
    for (_, subj), ls in split_by(lines, head):
        if subj:
            res[subj] = ls[1:]  # 見出しの行そのものは画面の見出しと重なるので落とす
    return res


def sections_yobi_mondai(lines):
    res = {}
    for (_, subj), ls in split_by(lines, bracket_head):
        if subj:
            res[subj] = ls
    return res


def sections_yobi_shushi(lines):
    """予備試験の出題趣旨は「問題文 →（出題の趣旨）→ 趣旨」の順。趣旨の部分だけを取る"""
    res = {}
    for (_, subj), ls in split_by(lines, bracket_head):
        if not subj:
            continue
        idx = None
        for i, l in enumerate(ls):
            if re.fullmatch(r'\s*（出題の趣旨）\s*', l):
                idx = i
                break
        if idx is not None:
            res[subj] = ls[idx + 1:]
    return res


def expand_tables(paras, tables):
    """段落の中の表の印を、マスの段落に戻す。返り値：(段落, 表の一覧)。
    表の一覧は {'at': 最初のマスの段落の番号, 'rows': 行数, 'cols': 列数, 'cells': [[行, 列, 行の数, 列の数], ...]}
    （cells の k 番目が paras[at + k]）。ページをまたいで続く表（間に文が無く、列の数が同じで次のページ）は1つにつなぐ。"""
    out, res = [], []
    last = None  # 直前に置いた表（間に文が入ったら None）
    for p in paras:
        m = re.fullmatch(re.escape(TABLE_MARK) + r'(\d+)', p)
        if not m:
            out.append(p)
            last = None
            continue
        t = tables[int(m.group(1))]
        if last is not None and last['cols'] == t['ncols'] and t['page'] == last['page'] + 1:
            base = last['rows']
            last['rows'] += t['nrows']
            last['page'] = t['page']
        else:
            last = {'at': len(out), 'rows': t['nrows'], 'cols': t['ncols'], 'cells': [], 'page': t['page']}
            res.append(last)
            base = 0
        for (r, c, rs, cs, text) in t['cells']:
            last['cells'].append([base + r, c, rs, cs])
            out.append(text)
    for t in res:
        del t['page']
    return out, res


def page_title(d):
    return '%s 令和%s年 %s（%s）' % (
        EXAM_LABEL[d['exam']], '元' if d['year'] == 1 else d['year'], KIND_LABEL[d['kind']],
        '全科目' if d['group'] == 'all' else d['group'])


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    cache = sys.argv[1]
    os.makedirs(cache, exist_ok=True)
    os.makedirs(OUT_DIR, exist_ok=True)
    sources = json.load(open(SOURCES, encoding='utf-8'))
    years = {}
    problems = []
    for d in sources:
        pdf = os.path.join(cache, d['pdf'].split('/')[-1])
        fetch(d['pdf'], pdf)
        tables = []
        lines = pdf_lines(pdf, tables)
        if d['exam'] == 'shiho' and d['kind'] == 'mondai':
            secs = sections_shiho_mondai(d['group'], lines)
        elif d['exam'] == 'shiho' and d['kind'] == 'shushi':
            secs = sections_shiho_shushi(lines)
        elif d['exam'] == 'shiho' and d['kind'] == 'jikkan':
            secs = sections_shiho_jikkan(d['group'], lines)
        elif d['exam'] == 'yobi' and d['kind'] == 'mondai':
            secs = sections_yobi_mondai(lines)
        elif d['exam'] == 'yobi' and d['kind'] == 'shushi':
            secs = sections_yobi_shushi(lines)
        else:
            continue
        y = years.setdefault((d['exam'], d['year']), {})
        for subj, ls in secs.items():
            paras, ts = expand_tables(to_paragraphs(ls), tables)
            if not paras:
                problems.append('空: %s %s %s %s' % (d['exam'], d['year'], d['kind'], subj))
                continue
            doc = {'paras': paras}
            if ts:
                doc['tables'] = ts
                for t in ts:
                    print('表: %s R%d %s %s 段落%d〜 %d行×%d列' % (d['exam'], d['year'], d['kind'], subj, t['at'], t['rows'], t['cols']))
            doc.update({'pdf': d['pdf'], 'page': d['page'], 'title': page_title(d)})
            y.setdefault(subj, {})[d['kind']] = doc
    index = []
    for (exam, year), subjects in sorted(years.items(), key=lambda kv: (kv[0][0], -kv[0][1])):
        name = '%s-R%d.json' % (exam, year)
        doc = {'exam': EXAM_LABEL[exam], 'year': year, 'subjects': {}}
        avail = {}
        for subj in SUBJECTS:
            if subj in subjects:
                doc['subjects'][subj] = subjects[subj]
                avail[subj] = [k for k in ('mondai', 'shushi', 'jikkan') if k in subjects[subj]]
        body = json.dumps(doc, ensure_ascii=False, separators=(',', ':'))
        with open(os.path.join(OUT_DIR, name), 'w', encoding='utf-8') as f:
            f.write(body)
        # rev：中身が変わったら変わる印。アプリは端末に保存した控えの rev と比べて、
        # 違っていれば取り直す（文の抜き出し方を直して作り直したときのため）
        rev = hashlib.sha1(body.encode('utf-8')).hexdigest()[:12]
        index.append({'exam': EXAM_LABEL[exam], 'year': year, 'file': name, 'rev': rev,
                      'bytes': len(body.encode('utf-8')), 'subjects': avail})
    with open(os.path.join(OUT_DIR, 'index.json'), 'w', encoding='utf-8') as f:
        json.dump({'version': 1, 'source': '法務省ウェブサイト', 'years': index}, f,
                  ensure_ascii=False, indent=1)
    for p in problems:
        print(p)
    for e in index:
        print(e['exam'], e['year'], e['bytes'], {k: ''.join(x[0] for x in v) for k, v in e['subjects'].items()})


if __name__ == '__main__':
    main()
