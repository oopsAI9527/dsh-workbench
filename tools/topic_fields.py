"""选题保存、草稿配置和自动写作共享的字段约定。"""
import json
import sys


STRUCTURES = {
    'story': '故事→观点', 'problem': '问题→拆解答案', 'counter': '现象→反直觉判断',
    'list': '逐条清单→归纳', 'timeline': '时间线→落点', 'contrast': '对比→分栏',
}
STRUCTURE_ALIASES = {label: code for code, label in STRUCTURES.items()}
STRUCTURE_ALIASES.update({label.replace('→', '到'): code for code, label in STRUCTURES.items()})
STRUCTURE_ALIASES.update({
    'story_first': 'story', 'scene_to_viewpoint': 'story', 'compare': 'contrast',
    'question_answer': 'problem', 'problem_answer': 'problem', 'problem_solution': 'problem',
    'phenomenon_contrarian': 'counter', 'phenomenon_counterintuitive': 'counter',
})
DIRECTIONS_TO_STRUCTURE = {
    # 当前 5 个方向（topic-pipeline.py 的 DIRECTIONS，2026-11-23 核实）：
    '共情': 'story', '拆解': 'problem', '反差': 'counter', '代价': 'story',
    '实用': 'list',
    # 「时间/旁观」是更早的 6 方向方案的遗留名，现指令已不产出，但库里老选题、
    # 以及 client.template.js 的 schema 仍可能带这两个值。保留映射，避免
    # validate_plan 对老数据整个跳过、以及选题指令把推荐结构渲染成「自选」。
    '时间': 'timeline', '旁观': 'contrast',
}

# 各文章类型的篇幅区间（与 topic-pipeline.py 的 ARTICLE_FORMS.words 一致，
# 改这里要同步改那边）。落库时校验 word_count 是否落在区间内。
FORM_WORD_RANGES = {
    '辟谣式': (800, 1500), '判断式': (600, 1200), '实测式': (1500, 2500),
    '故事式': (1500, 3000), '清单式': (1000, 2000), '共鸣式': (500, 1200),
    '介绍型': (1500, 2500), '教程型': (1200, 2500), '格言式': (240, 1000),
}


def validate_plan(plan):
    """落库前的一致性校验。只打 warning 不阻断——出骨架时允许改。

    查两件事（2026-11-23 加）：
      ① word_count 是否落在所选类型的篇幅区间内。
         格言式带 1800 字目标进写作，check-moyu 按格言式标准检查必然返工。
      ② direction 与 structure_type 是否匹配推荐映射。
         「方向=共情 但 结构=counter」这种矛盾组合会让写作端不知道听谁的。
    """
    warnings = []
    form = article_form_name(first(plan, 'articleForm', 'article_form'))
    words = first(plan, 'wordCount', 'word_count', default=None)
    if form in FORM_WORD_RANGES and words:
        try:
            lo, hi = FORM_WORD_RANGES[form]
            w = int(words)
            if not (lo <= w <= hi):
                warnings.append(
                    'word_count=%s 不在「%s」的篇幅区间 %d-%d 内' % (w, form, lo, hi))
        except (TypeError, ValueError):
            pass
    direction = first(plan, 'direction', 'topicRole', 'topic_role')
    structure = structure_code(first(plan, 'structureType', 'structure_type'))
    if direction in DIRECTIONS_TO_STRUCTURE and structure in STRUCTURES:
        rec = DIRECTIONS_TO_STRUCTURE[direction]
        if structure != rec:
            warnings.append(
                '方向「%s」推荐结构 %s（%s），实际填了 %s（%s）——如属有意为之可忽略'
                % (direction, rec, STRUCTURES[rec], structure, STRUCTURES[structure]))
    for w in warnings:
        print('  ⚠️ 选题一致性：%s' % w, file=sys.stderr)
    return warnings


def structure_code(value):
    if not isinstance(value, str):
        return value
    key = value.strip().lower().replace('-', '_')
    return key if key in STRUCTURES else STRUCTURE_ALIASES.get(key, value)


ARTICLE_FORM_NAMES = ('辟谣式', '判断式', '实测式', '故事式', '清单式', '共鸣式', '介绍型', '教程型', '格言式')
ARTICLE_FORM_ALIASES = {name[:-1] + suffix: name for name in ARTICLE_FORM_NAMES for suffix in ('式', '型')}


def article_form_name(value):
    return ARTICLE_FORM_ALIASES.get(value.strip(), value) if isinstance(value, str) else value


def first(source, *keys, default=''):
    for key in keys:
        value = source.get(key)
        if value is not None and value != '':
            return value
    return default


def writing_config(topic, config=None):
    topic = dict(topic or {})
    cfg = dict(config or {})
    for field, aliases in {
        'structureType': ('structure_type',), 'articleForm': ('article_form',),
        'formReason': ('form_reason',), 'direction': ('direction', 'topicRole', 'topic_role'),
        'angle': ('angle',), 'thesis': ('viewpoint',), 'words': ('word_count',),
        'readerPromise': ('reader_promise', 'reader_what_get', 'payoff'),
        'materialKind': ('material_kind',),
        # 2026-11-27 加：读者身份 + 作者站位。
        # 这两项要一路传到写稿指令——读者是谁决定用什么口吻、举什么例子；
        # 作者站位决定「一起扛」还是「教你怎么做」，共情成不成就看它。
        'readerWho': ('reader_who',),
        'authorRole': ('author_role',),
    }.items():
        value = first(cfg, field, *aliases, default=first(topic, *aliases))
        if value:
            if field == 'structureType':
                value = structure_code(value)
            elif field == 'articleForm':
                value = article_form_name(value)
            cfg[field] = value
    if cfg.get('direction'):
        cfg.setdefault('topicRole', cfg['direction'])
        if not cfg['topicRole']:
            cfg['topicRole'] = cfg['direction']
    return cfg


def outline_to_skeleton(outline_json):
    """把选题的 outline_json（JSON 字符串）转成写稿用的骨架文本。

    选题阶段生成的大纲是 [{heading, words, gist, ...}]，写稿阶段 Agent 需要
    一份能直接照着写的骨架。这里把它摊平成「第 N 节｜标题｜字数｜这一节写什么」，
    不丢任何字段，但不用 JSON 裸贴给 Agent（JSON 难读，Agent 容易只扫第一行）。

    没有大纲、或大纲是空的，返回空串——写稿侧据此判断「这篇没有骨架，自行安排」，
    而不是塞一段空壳。"""
    if not outline_json:
        return ""
    try:
        nodes = json.loads(outline_json)
    except (TypeError, ValueError):
        return ""
    if not isinstance(nodes, list) or not nodes:
        return ""
    lines = []
    for i, n in enumerate(nodes, 1):
        if not isinstance(n, dict):
            continue
        heading = (n.get("heading") or "").strip()
        words = n.get("words")
        gist = (n.get("gist") or "").strip()
        part = "第 %d 节" % i
        if heading:
            part += "｜" + heading
        if words:
            part += "｜约 %s 字" % words
        if gist:
            part += "｜" + gist
        lines.append(part)
    return "\n".join(lines)


def draft_config(conn, topic, config=None, title=None):
    cfg = writing_config(topic, config)
    topic = dict(topic or {})
    # 骨架：优先用户手填（config 里已有的 skeleton），否则从选题大纲兜底。
    # 这是「选题大纲 → 写稿」断链的修复点——以前 outline_json 只存选题表，
    # 写稿时 Agent 拿不到，等于白生成。
    if not cfg.get("skeleton") and topic.get("outline_json"):
        sk = outline_to_skeleton(topic.get("outline_json"))
        if sk:
            cfg["skeleton"] = sk
    if not cfg.get('titleSource'):
        if topic and (not title or title in (topic.get('title'), topic.get('best_title'))):
            cfg['titleSource'] = 'topic'
        else:
            cfg['titleSource'] = 'user' if title else 'theme'
    if cfg.get('styleCode') and not cfg.get('styleBody'):
        style = conn.execute('SELECT name, body_md FROM writing_styles WHERE code=?',
                             (cfg['styleCode'],)).fetchone()
        if style:
            cfg['styleBody'] = style['body_md'] or ''
            cfg['styleName'] = cfg.get('styleName') or style['name']
    return cfg


def insert_plan(conn, plan, material, job_id, timestamp):
    """Both API plans and pipeline results may use camelCase or snake_case.

    这是**所有选题落库的唯一共同关口**：
      · topic-pipeline.py 的 save_topics（批量/单条/灵感/二创）
      · workbench-db.py 的 save-plans（Agent 直接调 API 落库）

    reader_who / author_role **不做兜底**（2026-11-27 定）：
    这两个字段是「这篇对谁说话、作者站哪说话」，只有生成那一刻、
    看着素材全文的 Agent 才想得清楚。落库关口只有几个散字段，
    硬编一个模板值（按 direction 套句、从 hook 反推）只会得到一个
    「看起来有、实则万能空话」的假答案——那比空着更误导，
    因为它让一篇根本没想清楚读者的选题看起来像想清楚了。
    所以：Agent 不填就留空，选题库界面会把空显示成「缺读者定位 / 缺作者站位」。
    """
    validate_plan(plan)
    p = plan
    scores = p.get('scores') or {}
    role = first(p, 'topicRole', 'topic_role')
    direction = first(p, 'direction', default=role)
    structure = first(p, 'structureType', 'structure_type')
    digest = p.get('digest')
    def encoded(value):
        return json.dumps(value, ensure_ascii=False)
    fields = {
        'job_id': job_id, 'source_key': material['source_key'], 'title': p.get('title') or '（未命名）',
        'track': first(p, 'track', default=material.get('track')), 'skill': first(p, 'skill', default=material.get('skill')),
        'persona': p.get('persona'), 'kind': p.get('kind'), 'angle': p.get('angle'),
        'hook': first(p, 'hook', 'readerWhyClick', 'reader_why_click'),
        'payoff': first(p, 'payoff', 'readerWhatGet', 'reader_what_get'),
        'titles_json': encoded(p.get('titles') or []), 'best_title': first(p, 'bestTitle', 'best_title', 'title'),
        'digests_json': encoded(p.get('digests') or ([digest] if digest else [])), 'outline_json': encoded(p.get('outline') or []),
        'word_count': first(p, 'wordCount', 'word_count', default=None), 'effort': p.get('effort'),
        'needs_material': int(bool(first(p, 'needsMaterial', 'needs_material', default=False))),
        'viewpoint': first(p, 'viewpoint', default=material.get('viewpoint')),
        'structure_type': structure_code(structure),
        'direction': direction, 'topic_role': role or direction,
        'article_form': article_form_name(first(p, 'articleForm', 'article_form')),
        'form_reason': first(p, 'formReason', 'form_reason'),
        'public_theme': first(p, 'publicTheme', 'public_theme'), 'reader_why_click': first(p, 'readerWhyClick', 'reader_why_click'),
        'reader_what_get': first(p, 'readerWhatGet', 'reader_what_get'), 'reader_why_share': first(p, 'readerWhyShare', 'reader_why_share'),
        # 2026-11-27 加：读者身份（用失败经历定义）与作者站位（决定共情成不成）
        'reader_who': first(p, 'readerWho', 'reader_who'),
        'author_role': first(p, 'authorRole', 'author_role'),
        'source_type': first(p, 'sourceType', 'source_type', default=material.get('source_type')),
        'material_kind': first(material, 'materialKind', 'material_kind'),
        'material_facts': encoded(first(p, 'facts', 'materialFacts', 'material_facts', default=material.get('facts') or [])),
        'material_missing': encoded(first(p, 'missing', 'materialMissing', 'material_missing', default=material.get('missing') or [])),
        'source_url': first(p, 'url', 'sourceUrl', 'source_url', default=first(material, 'url', 'source_url')),
        'source_platform': first(p, 'platform', 'sourcePlatform', 'source_platform', default=material.get('platform')),
        'status': 'candidate', 'created_at': timestamp,
    }
    for name in ('emotion', 'difference', 'audience', 'window'):
        fields['score_' + name] = scores.get(name, p.get('score_' + name))
    columns = ', '.join(fields)
    params = ', '.join('?' for _ in fields)
    return conn.execute(f'INSERT INTO topics ({columns}) VALUES ({params})', tuple(fields.values())).lastrowid
