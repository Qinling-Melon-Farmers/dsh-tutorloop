"""Import provenance and chunks must survive concurrency or roll back together."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tutor import storage as db, materials


class TestImportTransactions(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.patch = patch.object(db, 'DB_PATH', self.root / 'test.sqlite3')
        self.patch.start()
        self.addCleanup(self.patch.stop)
        with db.connect():
            pass

    def test_two_processes_keep_both_manifests_and_deduplicate(self):
        for name in ('a', 'b'):
            (self.root / (name + '.txt')).write_text((name + ' source evidence. ') * 100, encoding='utf-8')
        env = {**os.environ, 'TUTOR_DB_PATH': str(db.DB_PATH), 'TUTOR_WORKSPACE_PATH': str(self.root),
               'PYTHONPATH': str(Path(__file__).resolve().parents[1])}
        code = 'import json,sys;from tutor.materials import import_file;print(json.dumps(import_file(sys.argv[1])))'
        children = [subprocess.Popen([sys.executable, '-X', 'utf8', '-c', code, name + '.txt'],
                                    env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                    for name in ('a', 'b', 'a')]
        results = []
        for child in children:
            out, err = child.communicate(timeout=30)
            self.assertEqual(child.returncode, 0, err.decode())
            results.append(json.loads(out))
        manifest = db.get_value('material_manifest_v1')['documents']
        self.assertEqual(len(manifest), 2)
        self.assertEqual(sum(len(r['documents']) for r in results), 2)
        self.assertEqual(sum(len(r['skipped']) for r in results), 1)
        self.assertEqual(db.count_chunks(), sum(d['chunk_count'] for d in manifest.values()))

    def test_failed_manifest_save_rolls_back_chunks_and_metadata(self):
        source = self.root / 'a.txt'
        source.write_text('A citeable passage. ' * 100, encoding='utf-8')
        with patch.dict(os.environ, {'TUTOR_WORKSPACE_PATH': str(self.root)}):
            with patch.object(db, 'set_value', side_effect=OSError('disk failed')):
                with self.assertRaisesRegex(OSError, 'disk failed'):
                    materials.import_file(str(source))
            self.assertEqual(db.count_chunks(), 0)
            self.assertIsNone(db.get_value('material_manifest_v1'))
            with db.connect() as con:
                self.assertEqual(con.execute('SELECT COUNT(*) FROM chunk_metadata').fetchone()[0], 0)
            self.assertGreater(materials.import_file(str(source))['added_chunks'], 0)

    def test_pdf_manifest_uses_same_atomic_boundary(self):
        rows = [{'id': 'PDF-test', 'text': 'evidence', 'title': 'test', 'kind': 'paper_pdf'}]
        with patch.object(db, 'set_value', side_effect=OSError('disk failed')):
            with self.assertRaises(OSError):
                db.import_document('paper_manifest_v1', 'digest', {'chunk_count': 1}, rows,
                                   {'schema_version': 1, 'documents': {}})
        self.assertEqual(db.count_chunks(), 0)
        self.assertEqual(db.import_document('paper_manifest_v1', 'digest', {'chunk_count': 1}, rows), (1, True))
        self.assertEqual(db.import_document('paper_manifest_v1', 'digest', {'chunk_count': 9}, rows), (0, False))
        self.assertEqual(db.get_value('paper_manifest_v1')['documents']['digest']['chunk_count'], 1)
