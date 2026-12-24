"""Print the minimum guide set for a pstack command. No model or network required."""
import json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
W = ROOT / "workflows"
P = W / "poteto-mode" / "playbooks"
SKILLS = {f.parent.name:f for f in W.glob("*/guide.md")}
BOOKS = {f.stem:f for f in P.glob("*.md")}
ALIASES = {"help":"poteto-help","帮助":"poteto-help","设置":"setup-pstack",
           "setup":"setup-pstack","review":"interrogate","debug":"bug-fix",
           "perf":"perf-issue","重构":"refactoring","code-review":"interrogate"}
MATCH = [
 ("session-pickup",r"继续上次|接手|交接|resume (?:the )?(?:session|task)"),
 ("interrogate",r"代码审查|审查.*(?:改动|代码)|审查一下|评审|review (?:the )?(?:diff|pr|code)"),
 ("perf-issue",r"性能|掉刻|卡顿|慢查询|\b(?:latency|tps|mspt|bottleneck|slowdown)\b"),
 ("bug-fix",r"修复|报错|崩溃|闪退|不生效|异常|\b(?:bug|debug|crash|fix)\b"),
 ("refactoring",r"重构|\brefactor"),
 ("statechart",r"状态图|\btla\+|\blean 4\b"),
 ("arena",r"比较.*方案|对比.*设计|方案对比"),
 ("tdd",r"测试驱动|\btdd\b"),
 ("technical-writing",r"写.*文档|撰写|更新.*readme"),
 ("how",r"怎么实现的|如何运作|解释一下|\bhow does\b"),
 ("feature",r"新增|加入|实现|添加|功能|\b(?:add|implement|feature)\b"),
]
def route(text):
    q = re.sub(r"^(?:\$?pstack|/pstack)(?:[:\s]+|$)", "", text.strip().casefold()).strip()
    first = (q.split() or ["help"])[0].strip("/$：:,，")
    key = ALIASES.get(first,first)
    if key in SKILLS:
        return [SKILLS[key]]
    if key not in BOOKS:
        key = next((k for k,p in MATCH if re.search(p,q,flags=re.ASCII)),None)
    if key in SKILLS:
        return [SKILLS[key]]
    return [SKILLS["poteto-mode"],BOOKS[key]] if key in BOOKS else [SKILLS["poteto-mode"]]

if __name__ == "__main__":
    print(json.dumps([f.relative_to(ROOT).as_posix() for f in route(" ".join(sys.argv[1:]))]))
