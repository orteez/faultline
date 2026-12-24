package wsserver

import "testing"

func TestMarshalResumeState(t *testing.T) {
	b, err := marshalResumeState(9)
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"type":"resumeState","tick":0,"hash":0,"data":null,"currentTurn":9}`; string(b) != want {
		t.Fatalf("got %s, want %s", b, want)
	}
}
