"""隔离 CLI 回归。使用临时工作区、测试数据库和本地假排版器。"""
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import shutil
import uuid
import unittest
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parent


class CheckGates(unittest.TestCase):
    def setUp(self):
        self.root = Path.cwd() / ('.check-test-' + uuid.uuid4().hex)
        self.root.mkdir()
        self.addCleanup(shutil.rmtree, self.root)
        self.d = self.root / 'drafts' / 'case'
        self.d.mkdir(parents=True)
        self.source = self.d / 'draft.md'
        self.source.write_text('他在六点半出门。', encoding='utf-8')
        (self.root / 'workbench').mkdir()
        self.db = sqlite3.connect(self.root / 'workbench' / 'workbench.db')
        self.addCleanup(self.db.close)
        self.db.execute('CREATE TABLE drafts(path, materials, theme, requirement, article_form, config_json, skill, status)')
        self.db.execute("INSERT INTO drafts VALUES ('drafts/case', '', '六点半', '六点半', '', '{}', 'moyu-writer', 'draft')")
        self.db.commit()
        self.env = dict(os.environ, DSH_WORKBENCH_HOME=str(self.root), DSH_WORKBENCH_SKILL_ROOT=str(self.root), PYTHONDONTWRITEBYTECODE='1')

    def cli(self, name, *args):
        return subprocess.run([sys.executable, '-X', 'utf8', TOOLS / name, self.d, *args],
                              capture_output=True, text=True, encoding='utf-8', env=self.env)

    def test_source_and_stage(self):
        (self.d / 'article.html').write_text('「旧稿」', encoding='utf-8')
        result = self.cli('check-all.py', '--stage=draft', '--hard-only', '--json')
        report = json.loads(result.stdout)
        self.assertEqual(report['hard_failed'], ['facts'])
        self.assertEqual([r['status'] for r in report['results']],
                         ['passed', 'unverified', 'passed', 'not_applicable'])
        self.assertEqual(self.cli('check-symbols.py', '--stage=layout').returncode, 1)
        self.db.execute('UPDATE drafts SET materials=?', ('【素材缺口】未说明是否六点半出门。\n\n【读者为什么点】六点半有多早？',))
        self.db.commit()
        self.assertEqual(self.cli('check-facts.py').returncode, 4)
        self.db.execute('UPDATE drafts SET materials=?', ('【素材事实】当日有雨。\n\n【素材缺口】未说明是否六点半出门。',))
        self.db.commit()
        self.assertEqual(self.cli('check-facts.py').returncode, 1)
        facts = self.root / 'facts.txt'
        for material, rc in [('六点半出门', 0), ('天气很好', 1), ('  ', 4)]:
            facts.write_text(material, encoding='utf-8')
            self.assertEqual(self.cli('check-facts.py', '--facts-file', facts).returncode, rc)
        self.source.write_text('天气很好', encoding='utf-8')
        facts.write_text('天气很好', encoding='utf-8')
        self.assertEqual(self.cli('check-facts.py', '--facts-file', facts).returncode, 3)

    def test_form_with_and_without_headings(self):
        for form, promise in [('教程型','操作'), ('故事式','人物'), ('判断式','例证')]:
            self.db.execute('UPDATE drafts SET config_json=?', (json.dumps({'articleForm': form}),))
            self.db.commit()
            for heading in ['', '## 主体\n']:
                with self.subTest(form=form, heading=heading):
                    self.source.write_text(heading + '记录动作。' * 300, encoding='utf-8')
                    result = self.cli('check-thesis.py', '--all')
                    self.assertEqual(result.returncode, 5, result.stderr)
                    self.assertIn(promise, result.stdout)
                    self.assertNotIn('占正文 100%', result.stdout)
        self.db.execute("UPDATE drafts SET article_form='格言式', skill='aws-wechat-article-writing'")
        self.db.commit()
        result = self.cli('check-draft.py')
        self.assertIn('格言体标准', result.stdout)
        self.assertNotIn('顺滑度', result.stdout)

    def test_section_ratio_is_review_only(self):
        text = '开门见山。' * 30 + '\n## 甲\n' + '街边摊。' * 200 + '\n## 乙\n小店。\n## 丙\n小镇。'
        self.source.write_text(text, encoding='utf-8')
        result = self.cli('check-structure.py')
        self.assertEqual(result.returncode, 5, result.stdout)
        self.source.write_text('众所周知' + text, encoding='utf-8')
        self.assertEqual(self.cli('check-structure.py').returncode, 1)

    def test_missing_stale_and_current_html(self):
        html = self.d / 'article.html'
        self.assertEqual(self.cli('check-symbols.py', '--stage=layout').returncode, 2)
        html.write_text('<p>正文</p>', encoding='utf-8')
        os.utime(html, (1, 1))
        self.assertEqual(self.cli('check-symbols.py', '--stage=layout').returncode, 1)
        os.utime(html, None)
        self.assertEqual(self.cli('check-symbols.py', '--stage=layout').returncode, 0)
        result = self.cli('check-all.py', '--stage=layout', '--json')
        report = json.loads(result.stdout)
        self.assertTrue(report['passed'])
        self.assertFalse(report['all_checked'])
        self.assertEqual(report['results'][1]['status'], 'not_applicable')

    def test_missing_script(self):
        module = runpy.run_path(str(TOOLS / 'check-all.py'))
        fn = module['run_one']
        with patch.dict(fn.__globals__, HERE=self.root):
            self.assertEqual(fn('symbols', self.d, 'draft')[0], 2)

    def test_finalize_uses_fresh_outputs(self):
        scripts = self.root / 'aws-wechat-article-writing' / 'scripts'
        scripts.mkdir(parents=True)
        stripper = scripts / 'write.py'
        formatter = self.root / 'aws-wechat-article-formatting' / 'scripts' / 'format.py'
        formatter.parent.mkdir(parents=True)
        output_script = "from pathlib import Path\nimport sys\nPath(sys.argv[-1]).write_text('当前稿', encoding='utf-8')\n"
        old = {}
        for name in ['draft-stripped.md', 'article.md', 'article.html']:
            path = self.d / name
            path.write_text('旧稿', encoding='utf-8')
            old[path] = path.read_bytes()
        for strip, fmt in [('raise SystemExit(1)', output_script), ('', output_script), (output_script, 'raise SystemExit(1)'), (output_script, '')]:
            stripper.write_text(strip, encoding='utf-8')
            formatter.write_text(fmt, encoding='utf-8')
            result = self.cli('finalize.py', '--skip-skill-check')
            self.assertNotEqual(result.returncode, 0)
            for path, value in old.items():
                self.assertEqual(path.read_bytes(), value)
        formatter.write_text(output_script, encoding='utf-8')
        result = self.cli('finalize.py', '--skip-skill-check')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.d / 'article.html').read_text(encoding='utf-8'), '当前稿')

    def test_first_person_experience(self):
        self.db.execute("UPDATE drafts SET materials='【素材事实】某地发布通知'")
        self.db.commit()
        cases = [
            ('11 月 21 日早上，我坐在桌前刷手机。', 1, 'fabricated scene'),
            ('说真的，我当时有点懵。', 1, 'fabricated feeling'),
            ('我不太同意这个读法。', 0, 'opinion is allowed'),
            ('股价涨，早期投资人会想，我这笔钱是不是该走了。', 0, 'third-party thought'),
        ]
        for text, expected, why in cases:
            self.source.write_text('# 标题\n\n' + text + '\n', encoding='utf-8')
            self.assertEqual(self.cli('check-experience.py').returncode, expected, why)
        self.db.execute("UPDATE drafts SET materials='【作者亲历】当天确实在桌前刷到'")
        self.db.commit()
        self.source.write_text('# 标题\n\n11 月 21 日早上，我坐在桌前刷手机。\n', encoding='utf-8')
        self.assertEqual(self.cli('check-experience.py').returncode, 0, 'provided record is left to human')
        self.db.execute("UPDATE drafts SET materials=''")
        self.db.commit()
        self.assertEqual(self.cli('check-experience.py').returncode, 4, 'no material means unverified')


if __name__ == '__main__':
    unittest.main()
