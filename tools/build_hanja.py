#!/usr/bin/env python3
"""ivLyricsHanja.js 안에 들어가는 한자 사전을 만든다.

사용법: python3 tools/build_hanja.py <원본 폴더>
원본 폴더에 필요한 파일
  gov.json    대법원 인명용 한자 (github.com/rutopio/Korean-Name-Hanja-Charset data-gov.json)
  hanja.txt   libhangul 한자 사전 (BSD, github.com/libhangul/libhangul)
  kanji.json  KANJIDIC 훈독·음독 (CC BY-SA 4.0 EDRDG, github.com/davidluzgouveia/kanji-data)
  pinyin.txt  github.com/mozillazg/pinyin-data (MIT)
  jyut6ping3.chars.dict.yaml  github.com/rime/rime-cantonese (CC BY 4.0)
  STCharacters.txt TSCharacters.txt JPShinjitaiCharacters.txt  github.com/BYVoid/OpenCC (Apache-2.0)
  unihan.db   Unihan (Unicode License, npm cjk-unihan)
결과: extensions/ivLyricsHanja.js 의 `/*DICT*/`...`/*END*/` 사이를 바꿔 넣는다.
한 글자 한 줄: 글자|훈음;훈음|부수|획수|일본 신자체의 원래 글자|번체(간체일 때)|간체(번체일 때)|훈독|음독|병음|월병
"""
import json, re, sqlite3, sys, pathlib, unicodedata
S = pathlib.Path(sys.argv[1]); R = pathlib.Path(__file__).resolve().parent.parent

def table(name):
    out = {}
    for l in (S / name).read_text(encoding='utf-8').splitlines():
        if l and not l.startswith('#') and '\t' in l:
            k, v = l.split('\t')[:2]
            if len(k) == 1: out[k] = [x for x in v.split() if len(x) == 1]
    return out

# ---- 한국 훈음
hun = {}
def add(c, h, e):
    h = re.sub(r'\s+', ' ', h).strip(' ,()'); e = e.strip()
    if not h or not e or not re.fullmatch(r'[가-힣]', e): return
    if (h, e) not in hun.setdefault(c, []): hun[c].append((h, e))
for x in json.loads((S / 'gov.json').read_text(encoding='utf-8')):
    c = chr(int(x['cd'], 16)); body = (x['in'] or '').split(':', 1)[-1]
    names = [n.strip() for n in (x['ineum'] or '').split(',')]
    for h, e in re.findall(r'([가-힣 ,]+?)\s*\(\s*([가-힣/ ]+)\s*\)', body):
        e = e.split('/')[-1].strip()
        # 두음법칙으로 적힌 음(이·여·낙)은 본음(리·녀·락)으로
        if len(e) == 1:
            k = ord(e) - 0xAC00; ini, rest = k // 588, k % 588
            for n in names:
                if len(n) == 1 and (ord(n) - 0xAC00) % 588 == rest and (ini, (ord(n) - 0xAC00) // 588) in ((11, 5), (11, 2), (2, 5)): e = n; break
        add(c, h, e)
lib = {}
for l in (S / 'hanja.txt').read_text(encoding='utf-8').splitlines():
    if l.startswith('#') or l.count(':') < 2: continue
    e, c, m = l.split(':', 2)
    if len(c) == 1:
        for h in m.split(','):
            m2 = re.fullmatch(r'\s*([가-힣 ]+?) ([가-힣])\s*', h)
            if m2 and m2[2] == e: lib.setdefault(c, []).append((m2[1], e))
for c, l in lib.items():
    if c not in hun: hun[c] = l
# 자료가 틀리거나 어색한 것, 자료에 없는 일본식 한자
FIX = {'樂':'즐길 락;노래 악;좋아할 요','車':'수레 차;수레 거','數':'셈 수;자주 삭','靜':'고요할 정','空':'빌 공','海':'바다 해','込':'담을 입','畑':'화전 전','峠':'고개 상','匂':'향내 내','働':'일할 동','辻':'네거리 십','枠':'테두리 화','凪':'바람 그칠 지','躾':'예절 가르칠 미','雫':'물방울 하','笹':'조릿대 세','俺':'나 엄','僕':'종 복','君':'임금 군','叶':'맞을 협','嘘':'불 허','咲':'필 소','喰':'먹을 식','腺':'샘 선','膵':'췌장 췌','噛':'물 교','掴':'잡을 괵','々':'같은 글자 반복','呑':'삼킬 탄','頬':'뺨 협','繋':'맬 계','囁':'속삭일 섭','眩':'어지러울 현','煌':'빛날 황','儚':'어두울 몽','錆':'자세할 창','刹':'절 찰','那':'어찌 나','掻':'긁을 소','撫':'어루만질 무','抉':'도려낼 결','這':'이 저','你':'너 니','她':'그녀 타','們':'들 문','嗎':'어조사 마','吧':'어조사 파','呢':'어조사 니','喊':'소리칠 함','哪':'어찌 나','您':'당신 니','咱':'나 찰','啊':'어조사 아','啦':'어조사 랍','哦':'읊조릴 아','愛':'사랑 애','吻':'입술 문','夠':'넉넉할 구','摟':'끌어안을 루','佢':'그 거','嘅':'어조사 개','咗':'어조사 저','唔':'아닐 오','冇':'없을 모','係':'맬 계','哋':'들 지','喺':'있을 혜','嚟':'올 려','啲':'조금 적','咁':'이렇게 감','乜':'무엇 먀','嗰':'그 개','啱':'맞을 암','睇':'볼 제','攞':'가질 라','揾':'찾을 온','搵':'찾을 온','冧':'무너질 림',
       '丼':'우물 정','倶':'함께 구','冨':'부유할 부','冴':'얼 호','凧':'연 궤','呉':'오나라 오','壷':'병 호','姫':'아가씨 희','娯':'즐길 오','尚':'오히려 상','屏':'병풍 병','嶌':'섬 도','惣':'모두 총','戸':'집 호','既':'이미 기','渕':'못 연','篭':'대바구니 롱','舎':'집 사','舗':'펼 포','諌':'간할 간','鋭':'날카로울 예','闘':'싸울 투','隈':'굽이 외','韮':'부추 구','頚':'목 경','飲':'마실 음','鵜':'사다새 제','榊':'신나무 신','椙':'삼나무 삼','狛':'짐승이름 박','宍':'고기 육','剥':'벗길 박','生':'날 생','里':'마을 리','過':'지날 과','影':'그림자 영','後':'뒤 후','行':'다닐 행;항렬 항'}
for c, v in FIX.items(): hun[c] = [tuple(x.rsplit(' ', 1)) for x in v.split(';')]
# 대표 훈음을 맨 앞에 (음이 같은 것은 그것 하나만, 다른 음은 뒤에 남김)
for l in (R / 'tools/hanja_common.txt').read_text(encoding='utf-8').splitlines():
    for t in ([] if l.startswith('#') else l.split()):
        c, h, e = t[0], t[1:-1], t[-1]
        if c in FIX and c not in '里過影': continue
        hun[c] = [(h, e)] + [x for x in hun.get(c, []) if x[1] != e]

# ---- 글자 모양 관계
ST, TS, JP = table('STCharacters.txt'), table('TSCharacters.txt'), table('JPShinjitaiCharacters.txt')
simp = {}
for t, ss in TS.items():
    if ss and ss[0] != t: simp[t] = ss[0]
# ---- Unihan
uni = {}
db = sqlite3.connect(S / 'unihan.db')
cols = [r[1] for r in db.execute('pragma table_info(unihan)')]
rs = 'kRSUnicode' if 'kRSUnicode' in cols else 'kRSKangXi'
for c, r, r2, n, m, ca in db.execute(f'select character,{rs},kRSKangXi,kTotalStrokes,kMandarin,kCantonese from unihan'):
    d = {}
    r = (r or r2 or '').split()
    if r:
        no = int(re.match(r'\d+', r[0])[0])
        d['r'] = unicodedata.normalize('NFKC', chr(0x2F00 + no - 1))
    if n: d['s'] = n.split()[0]
    if m: d['m'] = m.lower().split()
    if ca: d['c'] = ca.split()
    uni[c] = d
# ---- 일본어
kanji = json.loads((S / 'kanji.json').read_text(encoding='utf-8'))
kata = lambda s: ''.join(chr(ord(c) + 0x60) if 'ぁ' <= c <= 'ゖ' else c for c in s)
def kun(l):
    out = []
    for r in l:
        r = r.strip('-'); a, _, b = r.partition('.')
        v = a + (f'({b})' if b else '')
        if v and v not in out: out.append(v)
    # ぼし, び 처럼 앞말에 붙어 흐려진 꼴은 원래 꼴이 있으면 뺌
    plain = lambda v: unicodedata.normalize('NFC', unicodedata.normalize('NFD', v[0])[0]) + v[1:]
    return [v for v in out if plain(v) == v or plain(v) not in out]
def on(l):
    out = []
    for r in l:
        v = kata(r.strip('-'))
        if v not in out: out.append(v)
    return out
# ---- 중국어
pin = {}
for l in (S / 'pinyin.txt').read_text(encoding='utf-8').splitlines():
    m = re.match(r'U\+([0-9A-F]+): (\S+)', l)
    if m: pin[chr(int(m[1], 16))] = m[2].split(',')
jyut = {}
for l in (S / 'jyut6ping3.chars.dict.yaml').read_text(encoding='utf-8').split('...', 1)[1].splitlines():
    p = l.split('\t')
    if len(p) >= 2 and len(p[0]) == 1:
        w = float(p[2].rstrip('%')) if len(p) > 2 and p[2].strip() else 100
        jyut.setdefault(p[0], []).append((-w, len(jyut.get(p[0], [])), p[1]))

chars = set(hun) & set(chr(i) for i in range(0x3400, 0xA000))
chars = {c for c in chars if c in jyut or c in kanji or c in FIX}
chars |= {c for c, v in kanji.items() if len(c) == 1 and (v.get('freq') or v.get('grade') or v.get('jlpt_old') or v['readings_kun'])}
chars |= set(ST) | set(TS) | set(JP) | set(FIX)
chars = {c for c in chars if '\u3005' <= c <= '\ufaff' and not '\uac00' <= c <= '\ud7af'}
fq = {c for c, f in db.execute('select character,kFrequency from unihan where kFrequency is not null') if str(f).strip() in ('1', '2', '3', '4', '5')}
rows = []; nohun = []
for c in sorted(chars):
    u = uni.get(c, {})
    h = hun.get(c, [])[:4]
    k = kanji.get(c) or {'readings_kun': [], 'readings_on': []}
    ps = pin.get(c, [])[:4]
    if u.get('m') and u['m'][0] in ps: ps = [u['m'][0]] + [p for p in ps if p != u['m'][0]]
    js = [r for _, _, r in sorted(jyut.get(c, []))][:3]
    js.sort(key=lambda j: bool(re.search(r'(eng|aang)\d', j)) and any(re.sub(r'\d', '', x) in (re.sub(r'\d', '', j).replace('eng', 'ing'), re.sub(r'\d', '', j).replace('aang', 'ang')) for x in js))  # 노래에서는 문어음
    jp = JP.get(c, [''])[0]; tr = ' '.join(t for t in ST.get(c, []) if t != c)
    if not h and not any(t in hun for t in [jp, *ST.get(c, [])]):
        nohun.append(c)
        # 훈음도 없고 잘 안 쓰는 글자는 뺌
        if c not in fq and not (kanji.get(c) or {}).get('freq'): continue
    rows.append('|'.join([c, ';'.join(f'{a} {b}' if b else a for a, b in h), u.get('r', ''), str(u.get('s', '')), jp if jp != c else '', tr.replace(' ', ''), simp.get(c, ''),
                          ','.join(kun(k['readings_kun'])[:8]), ','.join(on(k['readings_on'])[:4]), ','.join(ps), ','.join(js)]))
data = '\n'.join(rows)
assert '`' not in data and '\\' not in data and '${' not in data
(S / 'out.txt').write_text(data, encoding='utf-8')
print(len(rows), '자', len(data.encode()) // 1024, 'KB, 훈음 없음', len(nohun))
print('자주 쓰는 중국 한자 중 훈음 없음:', ''.join(c for c in nohun if c in fq)[:200])
print('자주 쓰는 일본 한자 중 훈음 없음:', ''.join(c for c in nohun if (kanji.get(c) or {}).get('freq')))
js = R / 'extensions/ivLyricsHanja.js'
if js.exists():
    t = js.read_text(encoding='utf-8')
    t2 = re.sub(r'/\*DICT\*/`.*?`/\*END\*/', lambda m: '/*DICT*/`' + data + '`/*END*/', t, flags=re.S)
    assert t2 != t or data in t; js.write_text(t2, encoding='utf-8'); print('넣음', js.name)
