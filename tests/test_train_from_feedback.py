from pathlib import Path
import pytest
from datetime import datetime, timedelta, timezone

import sys
sys.path.insert(0, str(Path(__file__).parent.parent / "scripts"))

from train_from_feedback import (
    time_decay_weight,
    HALF_LIFE_DAYS,
    classify_entry,
    DEFAULT_CATEGORIES,
    is_positive,
    dpo_log_ratio,
    create_initial_model,
)

def test_time_decay_weight():
    now = datetime.now(timezone.utc).isoformat()
    weight = time_decay_weight(now)
    assert 0.99 <= weight <= 1.0

    half_life_ago = (datetime.now(timezone.utc) - timedelta(days=HALF_LIFE_DAYS, hours=1)).isoformat()
    weight_half = time_decay_weight(half_life_ago)
    assert 0.49 <= weight_half <= 0.51

def test_is_positive():
    assert is_positive({"reward": 1}) == True
    assert is_positive({"reward": -1}) == False
    assert is_positive({"signal": "positive"}) == True
    assert is_positive({"signal": "negative"}) == False
    assert is_positive({"feedback": "thumbsup"}) == True

def test_classify_entry():
    entry = {"context": "Need to write a new file for the test", "last_tool": "Write"}
    cats = classify_entry(entry, DEFAULT_CATEGORIES)
    assert "code_edit" in cats

    entry_git = {"message": "merge this pr", "last_tool": "Bash"}
    cats_git = classify_entry(entry_git, DEFAULT_CATEGORIES)
    assert "git" in cats_git

def test_dpo_log_ratio():
    adj = dpo_log_ratio(1.0, 0.1, beta=0.1)
    assert adj > 0

    adj = dpo_log_ratio(0.1, 1.0, beta=0.1)
    assert adj < 0


def test_time_decay_respects_offsets_and_clamps_future():
    instant = datetime.now(timezone.utc) - timedelta(days=7, hours=2)
    offset = timezone(timedelta(hours=-5))
    assert time_decay_weight(instant.isoformat()) == pytest.approx(0.5)
    assert time_decay_weight(instant.astimezone(offset).isoformat()) == pytest.approx(0.5)
    assert time_decay_weight((datetime.now(timezone.utc) + timedelta(days=2)).isoformat()) == 1.0
    assert time_decay_weight("invalid") == 0.25


def test_initial_model_uses_independent_uniform_priors():
    model = create_initial_model({"edit": {}, "review": {}})
    assert model["total_entries"] == 0
    assert set(model["categories"]) == {"edit", "review"}
    assert model["categories"]["edit"].alpha == 1.0
    assert model["categories"]["edit"].beta == 1.0
    assert model["categories"]["edit"] is not model["categories"]["review"]


def test_save_model_rejects_sibling_path_through_symlink(tmp_path, monkeypatch):
    import train_from_feedback as trainer

    root = tmp_path / "project"
    feedback = root / ".thumbgate"
    feedback.mkdir(parents=True)
    sibling = tmp_path / "project-backup"
    sibling.mkdir()
    target = sibling / "model.json"
    target.write_text("original")
    link = feedback / "model.json"
    link.symlink_to(target)
    monkeypatch.setattr(trainer, "PROJECT_ROOT", root)
    monkeypatch.setattr(trainer, "FEEDBACK_DIR", feedback)
    monkeypatch.setattr(trainer, "MODEL_FILE", link)
    with pytest.raises(ValueError, match="escapes allowed"):
        trainer.save_model({"categories": {}})
    assert target.read_text() == "original"
