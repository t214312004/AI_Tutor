"""Small, evidence-backed lesson state. No inferred grades or personality labels."""
import copy
import re

TASK_SCHEMA={'type':'object','additionalProperties':False,'properties':{
    'id':{'type':'string'},'title':{'type':'string'},
    'status':{'type':'string','enum':['todo','done']},
    'evidence_quote':{'type':'string'}},'required':['id','title','status','evidence_quote']}
LESSON_SCHEMA={'type':'object','additionalProperties':False,'properties':{
    'tasks':{'type':'array','items':TASK_SCHEMA},
    'confirmation_quote':{'type':'string'},
    'signal':{'type':'string','enum':['none','completed_step','repeated_correction']},
    'focus':{'type':'string'},'confidence':{'type':'string','enum':['low','high']}},
    'required':['tasks','confirmation_quote','signal','focus','confidence']}

TASK_ID_RE = re.compile(r'[a-zA-Z0-9_-]{1,40}')
PAGE_NUM_RE = re.compile(r'(?<!\d)(\d+)\s*頁')
COMPLETION_NEGATED_RE = re.compile('還沒|尚未|(?<!有)沒有|有沒有[^，。！？,.;；\\n]{0,20}(?:寫完|做完|完成|好了)|沒寫|沒做|沒完|未完成|未寫完|未做完|不是|不對|不要|嗎|呢|[?？]')
COMPLETION_DONE_RE = re.compile('完成|做完|寫完|寫好了|做好了|全部好了|都好了')
QUESTION_RE = re.compile(r'(?<![零一二兩三四五六七八九十百\d])([零一二兩三四五六七八九十百\d]+|這|那|某)\s*(?:道|個)?題')
CLAUSE_BREAK = re.compile(r'[，。！？,.;；\n]')
INCOMPLETE_RE = re.compile(
    r'(?:(?<!很)快要?|即將|差點|差一點|還差|想要?|需要|要|準備|打算|才能|必須|沒能|無法|不能|未能|沒法|如果|等我)'
    r'[^，。！？,.;；\n]{0,18}(?:完成|做完|寫完|好了)'
    r'|(?:完成|做完|寫完|寫好|做好)了?\s*(?:沒|再|後|以後|之前|才|的話|一半|部分|一部分|一點)'
    r'|(?:等一下|等下|將要|明天|還要|要把|預計|希望|只)\s*[^，。！？,.;；\n]{0,10}(?:完成|做完|寫完|好了)'
)
SUBJECTS = ('數學', '國語', '英文', '自然', '社會')

CONFIRMATION_NEGATED_RE = re.compile('不是|不對|不要|不好|不行|不可以|錯了|嗎|呢|[?？]')
CONFIRMATION_OK_RE = re.compile(
    r'(?:^|[，。！、,!.\s])(對[的啊呀]?|好[的啊呀]?|是的?|沒錯|確認|就這些)(?=$|[，。！、,!.\s])'
)


def empty_lesson():
    return {'tasks':[],'confirmation_quote':'','signal':'none','focus':'','confidence':'low'}

def validate_lesson(value):
    from .tutor import validate_visible_text
    if not isinstance(value,dict) or set(value)!=set(LESSON_SCHEMA['required']):raise ValueError('無效課程狀態')
    if value['signal'] not in ('none','completed_step','repeated_correction') or value['confidence'] not in ('low','high'):raise ValueError('無效觀察訊號')
    if any(not isinstance(value[k],str) or len(value[k])>200 for k in ('confirmation_quote','focus')):raise ValueError('課程文字過長')
    if not isinstance(value['tasks'],list) or len(value['tasks'])>12:raise ValueError('作業項目過多')
    ids=set()
    for task in value['tasks']:
        if not isinstance(task,dict) or set(task)!=set(TASK_SCHEMA['required']):raise ValueError('無效作業項目')
        if any(not isinstance(v,str) for v in task.values()):raise ValueError('無效作業文字')
        if not TASK_ID_RE.fullmatch(task['id']) or task['id'] in ids:raise ValueError('重複作業識別')
        if not 1<=len(task['title'].strip())<=160 or len(task['evidence_quote'])>300 or task['status'] not in ('todo','done'):raise ValueError('無效作業狀態')
        validate_visible_text(task['title'])
        ids.add(task['id'])
    return value

def identifies_task(quote,task,tasks,utterance):
    # Reject a clipped “寫完了” when the complete statement names a different task.
    def subjects(text):
        text = text.replace('英語', '英文')
        return {subject for subject in SUBJECTS if subject in text}

    target = subjects(task['title'])
    pages_target = set(PAGE_NUM_RE.findall(task['title']))
    questions_target = set(QUESTION_RE.findall(task['title']))
    # A different task mentioned later cannot supply the missing subject or page.
    other_subjects = subjects(utterance) - target
    other_pages = set(PAGE_NUM_RE.findall(utterance)) - pages_target
    clauses = [part for part in CLAUSE_BREAK.split(utterance)
               if COMPLETION_DONE_RE.search(part) and (quote in part or part in quote)]
    if not clauses:
        return False
    for clause in clauses:
        # Finishing one question is not completion of an entire worksheet.
        if set(QUESTION_RE.findall(clause)) - questions_target:
            return False
        spoken = subjects(clause)
        pages_spoken = set(PAGE_NUM_RE.findall(clause))
        if target and spoken and target.isdisjoint(spoken):
            return False
        if pages_spoken and pages_target and pages_spoken.isdisjoint(pages_target):
            return False
        if not spoken and target and other_subjects:
            return False
        if not pages_spoken and pages_target and other_pages:
            return False
    if len(tasks)==1 or task['title'] in quote:return True
    named = subjects(quote) & target
    if any(sum(subject in subjects(candidate['title']) for candidate in tasks)==1 for subject in named):return True
    pages=set(PAGE_NUM_RE.findall(quote)) & set(PAGE_NUM_RE.findall(task['title']))
    return any(sum(page in PAGE_NUM_RE.findall(candidate['title']) for candidate in tasks)==1 for page in pages)

def apply_lesson(session,proposal,utterance):
    """Only a fresh spoken quote or explicit UI action may confirm completion."""
    previous={t['id']:t for t in session.tasks}
    next_tasks=[]
    # Check the whole utterance. A provider may quote only "寫完了" from
    # "我還沒寫完了", which must not become proof of completion.
    completion_negated=bool(COMPLETION_NEGATED_RE.search(utterance) or INCOMPLETE_RE.search(utterance))
    for proposed in proposal['tasks']:
        task=copy.deepcopy(proposed);old=previous.get(task['id'])
        quote=task['evidence_quote'].strip()
        # Pictures alone must not silently mark the entire homework complete.
        supported=bool(quote and quote in utterance and not completion_negated
                       and COMPLETION_DONE_RE.search(quote)
                       and identifies_task(quote,task,proposal['tasks'],utterance))
        task['status']='done' if task['status']=='done' and (supported or (old and old['title']==task['title'] and old['status']=='done')) else 'todo'
        if task['status'] != 'done':
            task['evidence_quote'] = ''
        elif not supported and old:
            task['evidence_quote'] = old['evidence_quote']
        if task['id'] in session.manual_task_status and (not old or old['title']!=task['title']):
            session.manual_task_status.pop(task['id'])
        if task['id'] in session.manual_task_status:
            task['status']=session.manual_task_status[task['id']]
            task['evidence_quote']='學生在畫面上勾選' if task['status']=='done' else ''
        next_tasks.append(task)
    if not next_tasks:return False
    active_ids = {task['id'] for task in next_tasks}
    session.manual_task_status={key:value for key,value in session.manual_task_status.items()
                                if key in active_ids}
    changed=[(t['id'],t['title']) for t in next_tasks]!=[(t['id'],t['title']) for t in session.tasks]
    session.tasks=next_tasks
    if changed:session.plan_confirmed=False
    quote=proposal['confirmation_quote'].strip()
    confirmation_negated=bool(CONFIRMATION_NEGATED_RE.search(utterance))
    if quote and not confirmation_negated and CONFIRMATION_OK_RE.search(quote):
        # A separate “好” elsewhere must not turn a clipped “對” in “核對” into consent.
        tokens = {token.span(1) for token in CONFIRMATION_OK_RE.finditer(utterance)}
        if any((match.start() + token.start(1), match.start() + token.end(1)) in tokens
               for match in re.finditer(re.escape(quote), utterance)
               for token in CONFIRMATION_OK_RE.finditer(quote)):
            session.plan_confirmed = True
    return True

def lesson_state(session):
    return {'tasks':session.tasks,'confirmed':session.plan_confirmed,
            'all_done':bool(session.tasks) and session.plan_confirmed and all(t['status']=='done' for t in session.tasks)}
