package wsserver

import "testing"

func TestMarshalResumeStateWithoutSnapshot(t *testing.T) {
	b, err := marshalResumeState(nil, 9)
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"type":"resumeState","tick":0,"hash":0,"data":null,"currentTurn":9}`; string(b) != want {
		t.Fatalf("got %s, want %s", b, want)
	}
}
