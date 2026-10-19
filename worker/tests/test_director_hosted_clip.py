import pytest
import director_tools as dt

ROW = dict(id='atlas-seedance2.5',provider='atlas',kind='video',enabled=True,
           modes=['t2v','i2v'],max_seconds=30,capabilities={'min_seconds':4})
CTX = {'project_id':'fixture','episode_id':'episode'}

@pytest.fixture
def writes(monkeypatch):
    out=[]
    monkeypatch.setattr(dt.sb,'model_catalog',lambda:{ROW['id']:ROW,'h3-local':dict(kind='video',provider='local',enabled=True)})
    monkeypatch.setattr(dt,'_project_settings',lambda pid:{'video_model':ROW['id']})
    monkeypatch.setattr(dt.sb,'insert',lambda table,body:out.append(body) or dict(body,id='job'))
    return out

def test_selected_hosted_model_and_resolution(writes):
    result=dt.execute('generate_clip',dict(prompt='alley',duration_ms=4000,width=854,height=480),CTX)
    assert result['job_id']=='job'
    job=writes[0]
    assert (job['kind'],job['lane'],job['model_id'])==('api_generate','api',ROW['id'])
    assert job['payload']['model_key']==ROW['id']
    assert job['payload']['duration_ms']==4000
    assert job['payload']['width']==854
    assert job['payload']['height']==480

def test_explicit_local_model(writes):
    dt.execute('generate_clip',dict(prompt='alley',model_key='minimax-h3'),CTX)
    assert (writes[0]['model_id'],writes[0]['kind'],writes[0]['lane'])==('h3-local','clip_gen','gpu')

@pytest.mark.parametrize('args',[{'model_key':'missing'},{'duration_ms':3000},{'duration_ms':31000},{'mode':'r2v'},{'loras':[{'id':'style'}]}])
def test_invalid_request_never_queues_fallback(writes,args):
    assert dt.execute('generate_clip',dict(prompt='alley',**args),CTX).get('error')
    assert not writes
