"""只读取得当前稿件的检查上下文。路径按工作区解析，避免不同目录同名串稿。"""
import json
import sqlite3
from contextlib import closing
from pathlib import Path

from ws_path import resolve_workspace

PASS, FAIL, ERROR, NOT_APPLICABLE, UNVERIFIED, REVIEW = range(6)


def draft_context(directory):
    root = Path(resolve_workspace(str(Path(__file__).resolve().parents[1])))
    db = root / 'workbench' / 'workbench.db'
    if not db.is_file():
        return {}, {}
    with closing(sqlite3.connect(db.resolve().as_uri() + '?mode=ro', uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        for row in conn.execute('SELECT * FROM drafts'):
            if not row['path'] or (root / row['path'].replace('\\', '/')).resolve() != Path(directory).resolve():
                continue
            draft = dict(row)
            topic = {}
            if draft.get('topic_id'):
                linked = conn.execute('SELECT * FROM topics WHERE id=?', (draft['topic_id'],)).fetchone()
                topic = dict(linked) if linked else {}
            return draft, topic
    return {}, {}


def config(draft):
    value = draft.get('config_json') or draft.get('config') or {}
    return json.loads(value) if isinstance(value, str) else value


def article_form(draft, topic):
    return draft.get('article_form') or config(draft).get('articleForm') or topic.get('article_form') or ''
